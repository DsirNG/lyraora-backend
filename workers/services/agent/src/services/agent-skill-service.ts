import type { AgentSkillCreate, AgentSkillRecord, AgentSkillRepository } from "../interfaces/agent-skill-repository.js";
import { mergeBuiltinSkills } from "./builtin-agent-skills.js";

const SKILL_KEY = /^[a-z][a-z0-9-]{1,79}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;
const REGISTERED_TOOLS = new Set([
  "publish_post",
  "remember", "recall_memory",
  "query_knowledge", "create_knowledge", "start_knowledge_quiz", "record_knowledge_quiz",
  "emit_quiz", "emit_artifact", "blog_generate", "plan_tasks",
  "image_generate", "image_resend",
  "query_posts", "get_blog_post", "query_media_assets", "query_plans", "query_plan_series", "query_email_reminders", "query_unsynced_posts", "query_platform_connections", "query_hot_topics", "save_hot_topic",
  "delegate_subtask",
  "create_blog_draft", "update_blog_draft", "create_plan_series", "update_plan_series", "activate_plan_series", "retry_plan_series",
  "schedule_plan", "update_plan", "send_email", "email_reminder", "update_email_reminder",
  "search_web", "read_webpage",
  "generate_document", "convert_document", "read_audio", "transcribe_music", "run_python",
  "create_presentation", "report_presentation_progress", "get_presentation",
  "revise_presentation_slide", "retry_presentation", "search_presentation_images",
  "import_presentation_image", "prepare_presentation_image",
]);
const MAX_AUTO_SKILLS = 20;

export interface AgentSkillInput {
  skillKey: string;
  name: string;
  description: string;
  instructions: string;
  toolNames: string[];
}

export class AgentSkillValidationError extends Error {}

/** Owns validation and lifecycle rules for user-private Agent Skill versions. */
export class AgentSkillService {
  constructor(private readonly repository: AgentSkillRepository) {}

  async list(userId: number): Promise<AgentSkillRecord[]> {
    return mergeBuiltinSkills(await this.repository.listActive(userId), userId);
  }

  listToolOptions(): Array<{ name: string; description: string }> {
    return [{
      name: "publish_post",
      description: "经用户审批后，将已有文章同步到其 CSDN、掘金账号或微信公众号草稿箱。",
    }];
  }

  async create(userId: number, input: AgentSkillInput): Promise<AgentSkillRecord> {
    const skill = this.validate(input);
    if (skill.toolNames.some((toolName) => !REGISTERED_TOOLS.has(toolName))) {
      throw new AgentSkillValidationError("Skill包含未注册工具");
    }
    const created = await this.repository.createVersion(userId, {
      skillKey: skill.skillKey,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      toolNamesJson: JSON.stringify(skill.toolNames),
    });
    if (!created) throw new Error("Skill创建失败");
    return created;
  }

  async upsertAuto(
    userId: number,
    input: AgentSkillInput,
    sourceConversationId: number | null,
  ): Promise<AgentSkillRecord> {
    const normalizedTools = input.toolNames.filter((name) => REGISTERED_TOOLS.has(name) && name !== "publish_post");
    const skill = this.validate({ ...input, toolNames: normalizedTools });
    const payload = {
      skillKey: skill.skillKey,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      toolNamesJson: JSON.stringify(skill.toolNames),
      sourceConversationId,
    };
    const created = this.repository.upsertAutoVersion
      ? await this.repository.upsertAutoVersion(userId, payload, MAX_AUTO_SKILLS)
      : await this.repository.createVersion(userId, payload);
    if (!created) throw new Error("Skill自动沉淀失败");
    return created;
  }

  archive(userId: number, skillId: number): Promise<boolean> {
    if (skillId <= 0) return Promise.resolve(false);
    return this.repository.archive(userId, skillId);
  }

  private validate(input: AgentSkillInput): AgentSkillInput {
    const skillKey = input.skillKey.trim();
    const name = input.name.trim();
    const description = input.description.trim();
    const instructions = input.instructions.trim();
    if (!SKILL_KEY.test(skillKey)) throw new AgentSkillValidationError("Skill 标识格式不正确");
    if (!name || name.length > 120) throw new AgentSkillValidationError("Skill 名称不能为空且不能超过 120 个字符");
    if (!description || description.length > 500) {
      throw new AgentSkillValidationError("Skill 描述不能为空且不能超过 500 个字符");
    }
    if (!instructions || instructions.length > 12_000) {
      throw new AgentSkillValidationError("Skill 说明不能为空且不能超过 12000 个字符");
    }
    if (input.toolNames.length > 30 || input.toolNames.some((name) => !TOOL_NAME.test(name))) {
      throw new AgentSkillValidationError("Skill 工具列表格式不正确");
    }
    return { skillKey, name, description, instructions, toolNames: [...new Set(input.toolNames)] };
  }
}
