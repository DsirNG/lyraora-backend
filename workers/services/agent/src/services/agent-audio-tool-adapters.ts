import type { AgentModelEndpoint } from "../interfaces/agent-model-gateway.js";
import { AgentAudioError, type AgentAudioService } from "./agent-audio-service.js";
import type { AgentToolDefinition } from "./agent-tool-registry.js";
import type { AgentTool, AgentToolContext } from "./agent-tool-runtime.js";

export const AUDIO_TOOLS: AgentToolDefinition[] = [
  {
    name: "read_audio",
    description: "读取当前会话中用户上传的音频附件（如 .m4a、.mp3、.wav、.ogg、.aac、.flac），执行高精度语音转文字（ASR）及可选的声音/音乐听感特征分析。处理会议录音、口述笔记、播客总结、歌词识别、语气情绪或判断音乐曲风/配器时调用。只能传入上下文中真实存在的 attachmentId，不要猜测 ID。",
    parameters: {
      type: "object",
      properties: {
        attachmentId: { type: "integer", minimum: 1, description: "用户上传音频附件的真实 attachmentId" },
        mode: {
          type: "string",
          enum: ["auto", "transcribe", "understand"],
          description: "默认 auto（先转写人声，纯音乐或需听感分析时自动补充声学理解）；transcribe 仅语音转写；understand 侧重语气/乐器/曲风分析",
        },
        prompt: { type: "string", maxLength: 800, description: "可选，针对音频的具体关注点（如说话人、专业术语、乐器配器或情绪）" },
        language: { type: "string", maxLength: 8, description: "可选，ISO-639-1 语言代码提示，如 zh、en" },
      },
      required: ["attachmentId"],
      additionalProperties: false,
    },
  },
  {
    name: "transcribe_music",
    description: "对当前会话中用户上传的音乐/器乐/哼唱音频附件进行旋律音高与节奏提取（扒谱），返回估计调号、BPM 拍速、小节和弦、音符序列以及标准 ABC 记谱法与 MusicXML 乐谱源码。当用户要求把音频转成五线谱、小提琴谱、钢琴旋律谱、简谱或 MusicXML 时调用；拿到结果后请用 emit_artifact 输出 .abc 乐谱文件（前端会自动渲染可视化五线谱）及可选的 .musicxml 文件。",
    parameters: {
      type: "object",
      properties: {
        attachmentId: { type: "integer", minimum: 1, description: "用户上传音频附件的真实 attachmentId" },
        instrument: {
          type: "string",
          enum: ["violin", "flute", "vocal", "guitar", "piano", "auto"],
          description: "目标记谱乐器与音域约束，小提琴五线谱传 violin（自动约束在 G3 空弦及以上可拉奏音域）",
        },
        startSec: { type: "number", minimum: 0, maximum: 1800, description: "起始分析秒数，默认从 0 秒开始" },
        maxDurationSec: { type: "number", minimum: 5, maximum: 180, description: "最大分析时长（秒），默认 90 秒" },
        title: { type: "string", maxLength: 80, description: "可选，乐谱标题（如曲名）" },
      },
      required: ["attachmentId"],
      additionalProperties: false,
    },
  },
];

export const AUDIO_TOOL_INSTRUCTION =
  " When the user uploads an audio attachment (.m4a, .mp3, .wav, .ogg, .aac, .flac, .opus, .webm), never claim the audio cannot be read without calling an audio tool first: call read_audio for speech transcription, lyrics, or acoustic/style understanding, and call transcribe_music when the user asks to transcribe melody into sheet music, violin staff notation, ABC notation, or MusicXML. "
  + "After transcribe_music returns extracted notes and ABC/MusicXML notation, refine bowing/fingering/phrasing markings if requested (in ABC notation use v for down-bow, u for up-bow, and quoted fingerings or position notes carefully without breaking valid ABC syntax) and deliver a `.abc` file via emit_artifact (plus `.musicxml` when helpful) so the user receives an interactive rendered staff score card and downloadable score files. "
  + "Be transparent about musical texture: solo or clear-melody recordings transcribe with high fidelity, whereas full orchestral/ensemble mixes yield a predominant-melody draft that may simplify inner voices.";

type AudioEventSink = (event: string, data: Record<string, unknown>) => Promise<void>;

/** Adapts read_audio and transcribe_music with durable tool lifecycle events for main and subtask loops. */
export function createAudioTools(
  audioService: AgentAudioService,
  userId: number,
  endpoints: AgentModelEndpoint[],
  emit: AudioEventSink,
): Map<string, AgentTool> {
  return new Map(AUDIO_TOOLS.map((definition) => [definition.name, {
    definition: () => ({ ...definition, readOnly: true }),
    async execute(context: AgentToolContext, args: Record<string, unknown>) {
      const identity = { tool: definition.name, invocationId: context.invocationId };
      const startedAt = new Date().toISOString();
      await emit("tool_start", {
        ...identity,
        phase: "start",
        startedAt,
        args: {
          attachmentId: args.attachmentId,
          ...(definition.name === "read_audio"
            ? { mode: args.mode ?? "auto" }
            : { instrument: args.instrument ?? "violin", startSec: args.startSec ?? 0 }),
        },
      });
      let result;
      try {
        const data = definition.name === "read_audio"
          ? await audioService.readAudio(userId, args, endpoints, context.signal)
          : await audioService.transcribeMusic(userId, args, context.signal);
        context.signal.throwIfAborted();
        result = { ok: true, data };
      } catch (error) {
        const cancelled = context.signal.aborted;
        const failure = error instanceof AgentAudioError
          ? error
          : new AgentAudioError("AUDIO_TOOL_FAILED", "音频工具执行失败", 502, true);
        await emit("tool_error", {
          ...identity,
          error: cancelled ? "已停止音频分析" : failure.message,
          errorCode: cancelled ? "AUDIO_CANCELLED" : failure.code,
        });
        if (cancelled) context.signal.throwIfAborted();
        result = {
          ok: false,
          retryable: failure.retryable,
          errorCode: failure.code,
          data: { ok: false, error: failure.message, errorCode: failure.code },
        };
      }
      await emit("tool_result", { ...identity, result: result.data });
      return result;
    },
  } satisfies AgentTool]));
}
