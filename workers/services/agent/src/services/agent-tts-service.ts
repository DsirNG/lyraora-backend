import {
  AGENT_TTS_DEFAULT_VOICE,
  AGENT_TTS_VOICES,
  AgentTtsProviderError,
  type AgentTtsProviderPort,
  type AgentTtsQuotaRepositoryPort,
  type AgentTtsSynthesisResult,
  type AgentTtsVoice,
} from "../interfaces/agent-tts.js";

/** Spoken replies are capped so one click can never burn much quota. */
export const AGENT_TTS_MAX_SPOKEN_CHARS = 1200;

const TRUNCATION_SUFFIX = "后面内容请看文字回复。";
const CODE_FENCE_PLACEHOLDER = "代码部分请看文字回复。";

export class AgentTtsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AgentTtsError";
  }
}

export interface AgentTtsConfig {
  enabled: boolean;
  defaultVoice: AgentTtsVoice;
  /** Self-imposed monthly Azure budget, kept under the F0 free cap. */
  monthlyCharBudget: number;
  /** Slice of the budget only owners may spend, protecting their demo. */
  ownerReserveChars: number;
  ownerUserIds: ReadonlySet<number>;
  /** Per-user daily Azure cap for non-owners. */
  userDailyCharCap: number;
}

export interface AgentTtsRequestInput {
  text: unknown;
  voice?: unknown;
  rate?: unknown;
  signal?: AbortSignal;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export function parseAgentTtsConfig(env: {
  AZURE_TTS_ENABLED?: string;
  AZURE_TTS_MONTHLY_CHAR_BUDGET?: string;
  AZURE_TTS_OWNER_RESERVE_CHARS?: string;
  AZURE_TTS_OWNER_USER_IDS?: string;
  AZURE_TTS_USER_DAILY_CHAR_CAP?: string;
  AZURE_TTS_DEFAULT_VOICE?: string;
}): AgentTtsConfig {
  const monthlyCharBudget = parseNonNegativeInt(env.AZURE_TTS_MONTHLY_CHAR_BUDGET, 450_000);
  const ownerReserveChars = Math.min(
    parseNonNegativeInt(env.AZURE_TTS_OWNER_RESERVE_CHARS, 150_000),
    monthlyCharBudget,
  );
  const ownerUserIds = new Set(
    (env.AZURE_TTS_OWNER_USER_IDS ?? "")
      .split(",")
      .map((part) => Number(part.trim()))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  );
  const defaultVoice = (AGENT_TTS_VOICES as readonly string[]).includes(env.AZURE_TTS_DEFAULT_VOICE ?? "")
    ? (env.AZURE_TTS_DEFAULT_VOICE as AgentTtsVoice)
    : AGENT_TTS_DEFAULT_VOICE;
  return {
    enabled: env.AZURE_TTS_ENABLED?.trim().toLowerCase() === "true",
    defaultVoice,
    monthlyCharBudget,
    ownerReserveChars,
    ownerUserIds,
    userDailyCharCap: parseNonNegativeInt(env.AZURE_TTS_USER_DAILY_CHAR_CAP, 20_000),
  };
}

/**
 * Turns an agent markdown reply into text that sounds right read aloud:
 * code fences become a pointer to the written reply, links keep their
 * label, images and markup disappear, tables and lists flatten.
 */
export function cleanSpeechText(raw: string): string {
  let text = raw.replace(/\r\n?/g, "\n");
  // Fenced code blocks (``` or ~~~), including an unterminated final fence.
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, `\n${CODE_FENCE_PLACEHOLDER}\n`);
  // Images are dropped entirely; links keep only their visible label.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  // Bare URLs are unpronounceable; the written reply still has them.
  text = text.replace(/https?:\/\/\S+/g, "");
  // Inline code keeps its text.
  text = text.replace(/`([^`\n]+)`/g, "$1");
  // HTML tags.
  text = text.replace(/<[^>]+>/g, "");
  const lines = text.split("\n").map((line) => {
    let current = line.trim();
    if (/^\|?[\s:|-]+\|?$/.test(current) && current.includes("-")) return ""; // table separator
    if (current.includes("|")) {
      current = current.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim()).filter(Boolean).join("，");
    }
    current = current.replace(/^#{1,6}\s+/, ""); // heading
    current = current.replace(/^>\s?/, ""); // blockquote
    current = current.replace(/^(-{3,}|\*{3,}|_{3,})$/, ""); // horizontal rule
    current = current.replace(/^[-*+]\s+/, ""); // bullet list
    current = current.replace(/^\d+[.)]\s+/, ""); // numbered list
    current = current.replace(/^\[[ xX]\]\s+/, ""); // task checkbox
    return current;
  });
  text = lines.filter(Boolean).join("。");
  // Emphasis markers, keeping the wrapped text. Underscores only pair up
  // outside words so identifiers like hot_topics survive untouched.
  text = text
    .replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/___([^_]+)___/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1");
  text = text
    .replace(/\s+/g, " ")
    .replace(/。{2,}/g, "。")
    .replace(/\s+([，。！？；：、,.!?;:])/g, "$1")
    .trim();
  return text;
}

/** Caps spoken text at a sentence boundary so quota stays predictable. */
export function capSpeechText(text: string, maxChars = AGENT_TTS_MAX_SPOKEN_CHARS): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const budget = maxChars - Array.from(TRUNCATION_SUFFIX).length;
  const head = chars.slice(0, budget).join("");
  const boundary = Math.max(
    head.lastIndexOf("。"), head.lastIndexOf("！"), head.lastIndexOf("？"),
    head.lastIndexOf("."), head.lastIndexOf("!"), head.lastIndexOf("?"),
    head.lastIndexOf("；"), head.lastIndexOf(";"),
  );
  const kept = boundary >= Math.floor(budget / 2) ? head.slice(0, boundary + 1) : head;
  return kept + TRUNCATION_SUFFIX;
}

function utcWindows(now: Date): { monthStart: string; monthEnd: string; dayStart: string; dayEnd: string } {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    monthStart: new Date(monthStart).toISOString(),
    monthEnd: new Date(monthEnd).toISOString(),
    dayStart: new Date(dayStart).toISOString(),
    dayEnd: new Date(dayStart + 86_400_000).toISOString(),
  };
}

/**
 * Voice-reply use case: clean and cap the reply, enforce the Azure quota
 * policy (monthly budget + owner reserve + per-user daily cap), then walk
 * the provider chain Azure -> Edge. Any failure is reported so the
 * frontend can fall back to browser speechSynthesis.
 */
export class AgentTtsService {
  constructor(
    private readonly config: AgentTtsConfig,
    private readonly providers: readonly AgentTtsProviderPort[],
    private readonly quota: AgentTtsQuotaRepositoryPort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async synthesize(userId: number, input: AgentTtsRequestInput): Promise<AgentTtsSynthesisResult> {
    if (!this.config.enabled || this.providers.length === 0) {
      throw new AgentTtsError(503, "语音合成未启用");
    }
    if (typeof input.text !== "string" || input.text.trim() === "") {
      throw new AgentTtsError(400, "朗读文本不能为空");
    }
    const voice = this.resolveVoice(input.voice);
    const ratePercent = this.resolveRate(input.rate);
    const spokenText = capSpeechText(cleanSpeechText(input.text));
    if (spokenText === "") throw new AgentTtsError(400, "没有可朗读的内容");
    const chars = Array.from(spokenText).length;
    const isOwner = this.config.ownerUserIds.has(userId);
    const windows = utcWindows(this.now());
    const nowIso = this.now().toISOString();

    let quotaBlocked = false;
    for (const provider of this.providers) {
      let ledgerId: number | null = null;
      if (provider.name === "azure") {
        try {
          ledgerId = await this.quota.reserveAzure({
            userId,
            voice,
            chars,
            ...windows,
            allowedMonthlyChars: isOwner
              ? this.config.monthlyCharBudget
              : this.config.monthlyCharBudget - this.config.ownerReserveChars,
            dailyCharCap: isOwner ? null : this.config.userDailyCharCap,
            nowIso,
          });
        } catch {
          // Ledger unavailable (e.g. migration not applied yet): treat Azure
          // as unavailable and let the next provider / browser fallback win.
          console.warn("agent.tts.quota_ledger_unavailable");
          continue;
        }
        if (ledgerId === null) {
          quotaBlocked = true;
          continue;
        }
      } else {
        // Edge usage is recorded for visibility but never charged to Azure.
        ledgerId = await this.quota
          .recordUsage({ userId, provider: provider.name, voice, chars, status: "reserved", nowIso })
          .catch(() => null);
      }
      try {
        const audio = await provider.synthesize({ text: spokenText, voice, ratePercent, signal: input.signal });
        if (ledgerId !== null) await this.quota.markUsage(ledgerId, "success").catch(() => {});
        return { audio, provider: provider.name, chars, voice };
      } catch (error) {
        if (ledgerId !== null) await this.quota.markUsage(ledgerId, "failed").catch(() => {});
        const kind = error instanceof AgentTtsProviderError ? error.kind : "unavailable";
        console.warn("agent.tts.provider_failed", { provider: provider.name, kind });
        if (kind === "quota") quotaBlocked = true;
        // Fall through to the next provider; the browser is the last resort.
      }
    }
    if (quotaBlocked) {
      throw new AgentTtsError(429, "本月语音额度已用完，已切换为浏览器朗读");
    }
    throw new AgentTtsError(503, "语音合成暂不可用");
  }

  private resolveVoice(value: unknown): AgentTtsVoice {
    if (value === undefined || value === null || value === "") return this.config.defaultVoice;
    if (typeof value === "string" && (AGENT_TTS_VOICES as readonly string[]).includes(value)) {
      return value as AgentTtsVoice;
    }
    throw new AgentTtsError(400, "不支持的语音音色");
  }

  private resolveRate(value: unknown): number {
    if (value === undefined || value === null) return 0;
    if (typeof value !== "number" || !Number.isInteger(value) || value < -50 || value > 100) {
      throw new AgentTtsError(400, "语速参数不正确");
    }
    return value;
  }
}
