import type { AgentBillingPort, AgentTokenUsage } from "../interfaces/agent-billing-port.js";
import type { AgentModelEndpoint, AgentModelGateway } from "../interfaces/agent-model-gateway.js";
import { observeInput, prepareContext } from "./agent-context-engine.js";
import { containsSensitiveMemoryContent, MAX_MEMORIES, type AgentMemoryService } from "./agent-memory-service.js";
import type { AgentSkillService } from "./agent-skill-service.js";

export interface TurnLearningSnapshot {
  userId: number;
  conversationId: number;
  runVersion: number;
  userPrompt: string;
  finalAnswer: string;
  toolsUsed: string[];
  hadToolSelfHeal: boolean;
  hadWeakQuizItems: boolean;
}

interface ExtractedMemoryItem {
  memoryKey: string;
  kind: "PROFILE" | "PREFERENCE" | "LESSON" | "FACT" | "PROJECT";
  content: string;
  tags: string;
}

interface ExtractedSkillItem {
  skillKey: string;
  name: string;
  description: string;
  instructions: string;
  toolNames: string[];
}

interface ExtractionPayload {
  memories: ExtractedMemoryItem[];
  skill: ExtractedSkillItem | null;
}

const TOTAL_SELF_LEARN_BUDGET_MS = 25_000;
const MIN_ATTEMPT_BUDGET_MS = 1_500;
const CORRECTION_OR_TEACHING_SIGNAL = /(?:不要|别再|以后都|以后别|下次记得|记住|请记住|不对|搞错了|写错了|不是这样|换一种|按这个流程|按照这个步骤|固定格式|每次都|先.{1,20}再|avoid|never\s+use|always\s+use|from\s+now\s+on|remember\s+that|instead\s+of|workflow)/i;

const EXTRACTION_SCHEMA = {
  type: "object",
  properties: {
    memories: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          memoryKey: { type: "string" },
          kind: { type: "string", enum: ["PROFILE", "PREFERENCE", "LESSON", "FACT", "PROJECT"] },
          content: { type: "string" },
          tags: { type: "string" },
        },
        required: ["memoryKey", "kind", "content", "tags"],
        additionalProperties: false,
      },
    },
    skill: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          properties: {
            skillKey: { type: "string" },
            name: { type: "string" },
            description: { type: "string" },
            instructions: { type: "string" },
            toolNames: { type: "array", items: { type: "string" } },
          },
          required: ["skillKey", "name", "description", "instructions", "toolNames"],
          additionalProperties: false,
        },
      ],
    },
  },
  required: ["memories", "skill"],
  additionalProperties: false,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanKebabKey(raw: string, maxLength: number): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefixed = /^[a-z]/.test(normalized) ? normalized : `auto-${normalized}`;
  return prefixed.slice(0, maxLength).replace(/-+$/g, "");
}

/**
 * Post-turn reflection engine running inside Worker waitUntil:
 * distills user corrections into LESSON/PREFERENCE memories and reusable multi-step
 * workflows into AUTO skills without adding latency to the foreground turn.
 */
export class AgentSelfLearningService {
  constructor(
    private readonly modelGateway: AgentModelGateway,
    private readonly billing: AgentBillingPort,
    private readonly memory?: AgentMemoryService,
    private readonly skills?: AgentSkillService,
  ) {}

  /** Fast deterministic pre-filter so casual Q&A and secret-bearing prompts incur zero model calls. */
  static shouldReflect(snapshot: TurnLearningSnapshot): boolean {
    const prompt = snapshot.userPrompt.trim();
    if (!prompt || prompt.length < 4 || containsSensitiveMemoryContent(prompt)) return false;
    if (snapshot.hadToolSelfHeal) return true;
    if (CORRECTION_OR_TEACHING_SIGNAL.test(prompt)) return true;
    const distinctTools = new Set(snapshot.toolsUsed.filter((name) => name !== "remember" && name !== "recall_memory"));
    return distinctTools.size >= 2 && snapshot.toolsUsed.length >= 2;
  }

  async reflectTurnQuietly(snapshot: TurnLearningSnapshot): Promise<{
    reflected: boolean;
    memoriesSaved: number;
    skillSaved: string | null;
  }> {
    if ((!this.memory && !this.skills) || !AgentSelfLearningService.shouldReflect(snapshot)) {
      return { reflected: false, memoriesSaved: 0, skillSaved: null };
    }
    try {
      const deadline = Date.now() + TOTAL_SELF_LEARN_BUDGET_MS;
      const gateway = await this.modelGateway.candidates();
      if (gateway.endpoints.length === 0) {
        return { reflected: false, memoriesSaved: 0, skillSaved: null };
      }
      const [existingMemories, existingSkills] = await Promise.all([
        this.memory ? this.memory.listSummary(snapshot.userId, MAX_MEMORIES, snapshot.conversationId).catch(() => []) : Promise.resolve([]),
        this.skills ? this.skills.list(snapshot.userId).catch(() => []) : Promise.resolve([]),
      ]);
      const existingMemoryKeys = existingMemories
        .map((row) => `${row.memoryKey} (${row.kind})`)
        .slice(0, MAX_MEMORIES);
      const existingSkillKeys = [...new Set(existingSkills.map((row) => `${row.skillKey}: ${row.name}`))].slice(0, 40);
      const extracted = await this.callExtractionModel(
        gateway.endpoints,
        snapshot,
        existingMemoryKeys,
        existingSkillKeys,
        deadline,
      );
      if (!extracted) return { reflected: false, memoriesSaved: 0, skillSaved: null };

      await this.chargeQuietly(snapshot, extracted.usage, extracted.model);
      let memoriesSaved = 0;
      if (this.memory) {
        for (const item of extracted.payload.memories.slice(0, 3)) {
          if (containsSensitiveMemoryContent(`${item.memoryKey} ${item.content} ${item.tags}`)) continue;
          const key = cleanKebabKey(item.memoryKey, 120);
          if (key.length < 3 || !item.content.trim()) continue;
          try {
            await this.memory.remember(
              snapshot.userId,
              key,
              item.kind,
              item.content.trim().slice(0, 1200),
              snapshot.conversationId,
              item.tags.trim().slice(0, 240),
              snapshot.runVersion,
            );
            memoriesSaved++;
          } catch {
            // Skip invalid single memory entry without aborting skill persistence.
          }
        }
      }

      let skillSaved: string | null = null;
      const candidateSkill = extracted.payload.skill;
      if (this.skills && candidateSkill
        && !containsSensitiveMemoryContent(`${candidateSkill.name} ${candidateSkill.description} ${candidateSkill.instructions}`)) {
        const skillKey = cleanKebabKey(candidateSkill.skillKey, 79);
        if (skillKey.length >= 3 && candidateSkill.instructions.trim().length >= 20) {
          try {
            const saved = await this.skills.upsertAuto(snapshot.userId, {
              skillKey,
              name: candidateSkill.name.trim().slice(0, 120),
              description: candidateSkill.description.trim().slice(0, 500),
              instructions: candidateSkill.instructions.trim().slice(0, 8_000),
              toolNames: candidateSkill.toolNames,
            }, snapshot.conversationId);
            skillSaved = saved.skillKey;
          } catch {
            // Invalid tool names or manual collisions are safely rejected by AgentSkillService.
          }
        }
      }
      return { reflected: true, memoriesSaved, skillSaved };
    } catch (error) {
      console.warn("agent.self_learning.skipped", {
        conversationId: snapshot.conversationId,
        runVersion: snapshot.runVersion,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      return { reflected: false, memoriesSaved: 0, skillSaved: null };
    }
  }

  private async callExtractionModel(
    endpoints: AgentModelEndpoint[],
    snapshot: TurnLearningSnapshot,
    existingMemoryKeys: string[],
    existingSkillKeys: string[],
    deadline: number,
  ): Promise<{ payload: ExtractionPayload; usage: AgentTokenUsage; model: string } | null> {
    const systemPrompt = "你是 DinQorAI 的后台对话复盘与知识沉淀引擎。请审视刚结束的一轮对话，只提炼值得后续参考的稳定信息（自动记忆仅在本会话内生效），宁缺毋滥（没有则返回空数组和 null）：\n"
      + "1. memories：提取用户的明确纠偏规则/避坑教训（LESSON，如输出禁忌、工具先后顺序、错误参数教训）、稳定偏好（PREFERENCE）、身份背景（PROFILE）或长期项目上下文（PROJECT）。不要重复记录一次性问题细节或秘密凭据。若与已有 memoryKey 同一主题，必须复用原 memoryKey 更新，并给出 3~6 个空格分隔的中文同义检索词 tags。\n"
      + "2. skill：仅当用户明确教授了一套可复用的工作流步骤，或本轮成功组合多个工具完成了一套以后可复用的标准操作流程（SOP）时，提炼为可复用 Skill（英文 kebab-case skillKey、简明中文名称、一句话适用场景 description、分步中文操作指南 instructions、涉及的内置工具名数组 toolNames）。普通问答或单工具简单查询必须返回 skill: null。若与已有自动技能同类则复用该 skillKey 升级；不要覆盖用户手动创建的同名技能。";
    const userContent = JSON.stringify({
      userPrompt: snapshot.userPrompt.slice(0, 3_000),
      toolsUsed: snapshot.toolsUsed,
      hadToolSelfHeal: snapshot.hadToolSelfHeal,
      finalAnswerExcerpt: snapshot.finalAnswer.slice(0, 2_000),
      existingMemoryKeys,
      existingSkillKeys,
    });

    for (const endpoint of endpoints) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < MIN_ATTEMPT_BUDGET_MS) break;
      try {
        const chatCompletions = endpoint.apiStyle === "CHAT_COMPLETIONS";
        const url = endpoint.baseUrl.replace(/\/+$/, "") + (chatCompletions ? "/chat/completions" : "/responses");
        const { stats } = prepareContext(endpoint, [
          { role: "system", content: systemPrompt }, { role: "user", content: userContent },
        ], EXTRACTION_SCHEMA);
        const body = chatCompletions
          ? {
            model: endpoint.model,
            max_completion_tokens: stats.output,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userContent },
            ],
            response_format: {
              type: "json_schema",
              json_schema: { name: "agent_self_learning", strict: true, schema: EXTRACTION_SCHEMA },
            },
          }
          : {
            model: endpoint.model,
            store: false,
            max_output_tokens: stats.output,
            instructions: systemPrompt,
            input: [{ role: "user", content: userContent }],
            text: {
              format: {
                type: "json_schema",
                name: "agent_self_learning",
                strict: true,
                schema: EXTRACTION_SCHEMA,
              },
            },
          };
        const response = await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(remainingMs),
        });
        if (!response.ok) continue;
        const json: unknown = await response.json();
        const parsed = parseExtractionResponse(json, chatCompletions);
        if (parsed) {
          observeInput(endpoint, stats.raw, parsed.usage.inputTokens);
          console.info("agent.model.context", { model: endpoint.model, ...stats, learning: true, actual: parsed.usage.inputTokens });
          return { ...parsed, model: endpoint.model };
        }
      } catch {
        // Fall through to backup endpoint while total budget remains.
      }
    }
    return null;
  }

  private async chargeQuietly(
    snapshot: TurnLearningSnapshot,
    usage: AgentTokenUsage,
    model: string,
  ): Promise<void> {
    if (usage.inputTokens === 0 && usage.outputTokens === 0) return;
    try {
      await this.billing.chargeTokens({
        userId: snapshot.userId,
        bizType: "agent-turn",
        bizKey: `conv:${snapshot.conversationId}:run:${snapshot.runVersion}:self-learn`,
        bizRef: `conv:${snapshot.conversationId}`,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        model,
        remark: "智能体后台复盘学习",
      });
    } catch {
      // Billing errors in background waitUntil must not surface to completed turns.
    }
  }
}

function parseExtractionResponse(
  raw: unknown,
  chatCompletions: boolean,
): { payload: ExtractionPayload; usage: AgentTokenUsage } | null {
  if (!isRecord(raw)) return null;
  let text = "";
  if (chatCompletions) {
    const choice = Array.isArray(raw.choices) && isRecord(raw.choices[0]) ? raw.choices[0] : null;
    const message = choice && isRecord(choice.message) ? choice.message : null;
    if (typeof message?.content === "string") text = message.content;
  } else if (typeof raw.output_text === "string") {
    text = raw.output_text;
  } else if (Array.isArray(raw.output)) {
    for (const item of raw.output) {
      if (!isRecord(item) || !Array.isArray(item.content)) continue;
      for (const block of item.content) {
        if (isRecord(block) && typeof block.text === "string") text += block.text;
      }
    }
  }
  if (!text.trim()) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!isRecord(parsed) || !Array.isArray(parsed.memories)) return null;
  const usageRaw = isRecord(raw.usage) ? raw.usage : null;
  const inputTokens = Number(chatCompletions ? usageRaw?.prompt_tokens : usageRaw?.input_tokens) || 0;
  const outputTokens = Number(chatCompletions ? usageRaw?.completion_tokens : usageRaw?.output_tokens) || 0;
  const details = isRecord(chatCompletions ? usageRaw?.prompt_tokens_details : usageRaw?.input_tokens_details)
    ? (chatCompletions ? usageRaw?.prompt_tokens_details : usageRaw?.input_tokens_details) as Record<string, unknown>
    : null;
  const cachedTokens = Number(details?.cached_tokens) || 0;
  const memories: ExtractedMemoryItem[] = [];
  for (const item of parsed.memories) {
    if (!isRecord(item) || typeof item.memoryKey !== "string" || typeof item.content !== "string") continue;
    const kind = ["PROFILE", "PREFERENCE", "LESSON", "FACT", "PROJECT"].includes(String(item.kind))
      ? item.kind as ExtractedMemoryItem["kind"]
      : "LESSON";
    memories.push({
      memoryKey: item.memoryKey,
      kind,
      content: item.content,
      tags: typeof item.tags === "string" ? item.tags : "",
    });
  }
  let skill: ExtractedSkillItem | null = null;
  if (isRecord(parsed.skill)
    && typeof parsed.skill.skillKey === "string"
    && typeof parsed.skill.name === "string"
    && typeof parsed.skill.description === "string"
    && typeof parsed.skill.instructions === "string") {
    skill = {
      skillKey: parsed.skill.skillKey,
      name: parsed.skill.name,
      description: parsed.skill.description,
      instructions: parsed.skill.instructions,
      toolNames: Array.isArray(parsed.skill.toolNames)
        ? parsed.skill.toolNames.filter((name): name is string => typeof name === "string")
        : [],
    };
  }
  return { payload: { memories, skill }, usage: { inputTokens, outputTokens, cachedTokens } };
}
