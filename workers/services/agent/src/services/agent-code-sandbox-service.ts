import type { AgentAttachmentReference } from "../interfaces/agent-attachment.js";
import type { AgentCodeSandboxPort, CodeSandboxExecutionResult, CodeSandboxInspectImage } from "../interfaces/agent-code-sandbox.js";
import { AgentCodeSandboxError } from "../mappers/http-code-sandbox-mapper.js";
import {inspectOffice, meetsChecks, type FileGoal, type FileChecks} from "./agent-file-goal.js";
import { AgentAttachmentError, type AgentAttachmentService } from "./agent-attachment-service.js";

const MAX_CODE_CHARS = 60_000;
const MAX_INPUT_ATTACHMENTS = 5;

export type SandboxUserMessageInputMode = "latest" | "recent";
export type SandboxUserMessageReader = (
  mode: SandboxUserMessageInputMode,
  signal?: AbortSignal,
) => Promise<Array<{ runVersion: number; content: string; createdAt?: string }>>;

export interface SandboxArtifactFileEntry {
  path: string;
  content: string;
  language: string;
  contentType: string;
  url: string;
  size: number;
  attachmentId: number;
  assetId?: number;
}

export interface SandboxExecutionOutcome {
  interruptedUpload?: { expected: number; failedPosition: number };
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  mountedInputs: string[];
  stdout: string;
  stderr: string;
  inspectedImageCount: number;
  inspectedImages: Array<{
    name: string;
    contentType: string;
    size: number;
    width?: number;
    height?: number;
  }>;
  inspectAttachments: Array<AgentAttachmentReference & { dataUrl: string }>;
  deliveredFiles: Array<{
    checks?: FileChecks;
    name: string;
    contentType: string;
    size: number;
    attachmentId: number;
    assetId?: number;
    url: string;
  }>;
  artifact?: {
    id: string;
    kind: "document";
    name: string;
    summary?: string;
    entry: string;
    files: SandboxArtifactFileEntry[];
  };
  hint: string;
}

/** Coordinates owner-verified attachment mounting, isolated Python execution, and OSS file delivery. */
export class AgentCodeSandboxService {
  constructor(
    private readonly attachments: AgentAttachmentService,
    private readonly sandbox: AgentCodeSandboxPort,
    private readonly media?: Pick<import("../interfaces/agent-image-media-port.js").AgentImageMediaPort, "readOwned"> & {
      transferSource?(userId:number,id:number,signal?:AbortSignal):Promise<{mediaKey:string;size?:number;contentType:string}|null>;
    },
    private readonly direct = false,
  ) {}

  get configured(): boolean {
    return this.sandbox.configured;
  }

  private async resultKey(userId:number, conversationId:number, runVersion:number, invocationId?:string) {
    const scope = JSON.stringify(invocationId === undefined
      ? ["sandbox-workspace-v1",userId,conversationId,runVersion]
      : ["sandbox-result-v1",userId,conversationId,runVersion,invocationId]);
    const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(scope));
    return Array.from(new Uint8Array(digest), n=>n.toString(16).padStart(2,"0")).join("");
  }

  async recover(userId:number, conversationId:number, runVersion:number, invocationId:string,
      args:Record<string,unknown>, signal:AbortSignal, claim:()=>Promise<boolean>, goal?:FileGoal) {
    if (!this.sandbox.readResult) return;
    signal.throwIfAborted();
    const key = await this.resultKey(userId,conversationId,runVersion,invocationId);
    const executed = await this.sandbox.readResult(key,signal,undefined,this.direct ? userId : undefined);
    if (!executed.outputFiles.length || executed.exitCode !== 0 || executed.timedOut) return;
    return this.deliver(executed,userId,conversationId,runVersion,invocationId,args,signal,undefined,claim,goal);
  }

  async execute(
    userId: number,
    conversationId: number,
    runVersion: number,
    invocationId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    stage?: (name: string, metrics?: Record<string, number | boolean>) => Promise<void>,
    claim?:()=>Promise<boolean>,
    readUserMessages?: SandboxUserMessageReader,
    goal?: FileGoal,
  ): Promise<SandboxExecutionOutcome> {
    signal?.throwIfAborted();
    if (!this.sandbox.configured) {
      throw new AgentCodeSandboxError("SANDBOX_UNCONFIGURED", "代码沙箱服务尚未配置", 503, false);
    }

    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim() || code.length > MAX_CODE_CHARS) {
      throw new AgentCodeSandboxError("INVALID_SANDBOX_CODE", "请提供非空且长度合法的 Python 代码", 400, false);
    }

    const rawIds = Array.isArray(args.attachmentIds) ? args.attachmentIds : [];
    if (rawIds.length > MAX_INPUT_ATTACHMENTS) {
      throw new AgentCodeSandboxError("TOO_MANY_ATTACHMENTS", "单次最多挂载 5 个附件", 400, false);
    }
    const attachmentIds: number[] = [];
    for (const value of rawIds) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new AgentCodeSandboxError("INVALID_ATTACHMENT_ID", "请传入会话上下文中真实有效的 attachmentId", 400, false);
      }
      if (!attachmentIds.includes(value)) attachmentIds.push(value);
    }

    const assets = args.assetIds === undefined ? [] : args.assetIds;
    if (!Array.isArray(assets) || assets.some(id => !Number.isSafeInteger(id) || id < 1)) {
      throw new AgentCodeSandboxError("INVALID_ASSET_ID", "请使用有效的图片素材 ID", 400, false);
    }
    const messageMode = args.userMessageInputs;
    if (messageMode !== undefined && messageMode !== "latest" && messageMode !== "recent") {
      throw new AgentCodeSandboxError("INVALID_MESSAGE_INPUT", "userMessageInputs 仅支持 latest 或 recent", 400, false);
    }
    if (messageMode !== undefined && !readUserMessages) {
      throw new AgentCodeSandboxError("MESSAGE_INPUT_UNAVAILABLE", "当前上下文不支持挂载对话消息原文", 400, false);
    }
    const messageInputs: Array<{ name: string; bytes: Uint8Array }> = [];
    if (messageMode && readUserMessages) {
      const ownedMessages = (await readUserMessages(messageMode, signal))
        .filter((item) => typeof item.content === "string" && item.content.trim().length > 0);
      if (ownedMessages.length === 0) {
        throw new AgentCodeSandboxError("MESSAGE_INPUT_EMPTY", "当前会话没有可挂载的用户消息原文", 400, false);
      }
      const encoder = new TextEncoder();
      const latest = ownedMessages[ownedMessages.length - 1]!;
      messageInputs.push({ name: "user_message_latest.txt", bytes: encoder.encode(latest.content) });
      if (messageMode === "recent" || (ownedMessages.length > 1 && latest.content.trim().length < 200)) {
        const serialized = JSON.stringify(
          ownedMessages.map((item, idx) => ({
            index: idx + 1,
            turn: item.runVersion,
            ...(item.createdAt ? { createdAt: item.createdAt } : {}),
            content: item.content,
          })),
          null,
          2,
        );
        messageInputs.push({ name: "user_messages.json", bytes: encoder.encode(serialized) });
      }
    }
    if (assets.length + rawIds.length + messageInputs.length > 10) {
      throw new AgentCodeSandboxError("TOO_MANY_INPUTS", "附件、消息原文与素材合计最多 10 个，请分批处理", 400, false);
    }
    await stage?.("read_inputs", { attachments: attachmentIds.length, assets: assets.length, messages: messageInputs.length });
    const inputs:import('../interfaces/agent-code-sandbox.js').CodeSandboxInputFile[] = [];
    const resultKey = claim ? await this.resultKey(userId,conversationId,runVersion,invocationId) : undefined;
    const directKey = this.direct ? resultKey : undefined;
    const inputCount = attachmentIds.length + new Set(assets).size;
    const inputProgress = async (completed: number) => {
      if (completed < inputCount) await stage?.("input_progress", { completed, total: inputCount });
    };
    for (const id of attachmentIds) {
      signal?.throwIfAborted();
      try {
        const staged = directKey && await this.attachments.stageSandboxInput({owner:userId,key:directKey,index:inputs.length},{attachmentId:id},signal);
        if (staged) {
          inputs.push({name:staged.name,transfer:staged.transfer});
          await inputProgress(inputs.length);
          continue;
        }
        const owned = await this.attachments.readOwnedBytes(userId, id, signal);
        inputs.push({ name: owned.name, bytes: owned.bytes });
        await inputProgress(inputs.length);
      } catch (error) {
        if (error instanceof AgentAttachmentError) {
          throw new AgentCodeSandboxError(
            "ATTACHMENT_READ_FAILED",
            error.message,
            error.status,
            error.status >= 500,
          );
        }
        throw error;
      }
    }

    let total = inputs.reduce((sum, file) => sum + (file.transfer?.size ?? file.bytes!.byteLength), 0);
    for (const msgFile of messageInputs) {
      total += msgFile.bytes.byteLength;
      if (msgFile.bytes.byteLength > 20 * 1024 * 1024 || total > 25 * 1024 * 1024) {
        throw new AgentCodeSandboxError("INPUT_TOO_LARGE", "单文件最多 20 MiB，合计最多 25 MiB，请分批处理", 413, false);
      }
      inputs.push(msgFile);
    }
    const uniqueAssets = [...new Set<number>(assets)];
    const readAsset = async (id: number, index: number) => {
      signal?.throwIfAborted();
      if (!this.media) throw new AgentCodeSandboxError("MEDIA_UNCONFIGURED", "图片素材服务未配置", 503, false);
      const media = this.media;
      const image = await (async () => {
        if (directKey && media.transferSource) {
          const source = await media.transferSource(userId,id,signal);
          if (source) {
            const staged = await this.attachments.stageSandboxInput({owner:userId,key:directKey,index:attachmentIds.length+index},source,signal);
            if (staged) return staged;
          }
        }
        signal?.throwIfAborted();
        return media.readOwned(userId, id, signal);
      })().catch(() => {
        signal?.throwIfAborted();
        throw new AgentCodeSandboxError("ASSET_READ_FAILED", "读取原图失败，请稍后重试", 502, true);
      });
      signal?.throwIfAborted();
      if (!image) throw new AgentCodeSandboxError("ASSET_NOT_FOUND", "找不到当前用户的图片素材", 404, false);
      const ext = /^image\/(png|jpeg|webp|gif|avif|bmp|tiff)$/i.exec(image.contentType)?.[1];
      const size = "transfer" in image ? image.transfer.size : image.bytes.byteLength;
      if (!ext || !size) throw new AgentCodeSandboxError("INVALID_IMAGE", "图片格式不支持或内容为空", 400, false);
      total += size;
      if (size > 20 * 1024 * 1024 || total > 25 * 1024 * 1024) {
        throw new AgentCodeSandboxError("INPUT_TOO_LARGE", "单文件最多 20 MiB，合计最多 25 MiB，请分批处理", 413, false);
      }
      const name = `asset_${String(index + 1).padStart(2, "0")}_${id}.${ext}`;
      return "transfer" in image ? {name,transfer:image.transfer} : { name, bytes: image.bytes };
    };
    // Bound simultaneous downloads while preserving storyboard order.
    for (let start = 0; start < uniqueAssets.length; start += 2) {
      const batch = uniqueAssets.slice(start, start + 2);
      inputs.push(...await Promise.all(batch.map((id, offset) => readAsset(id, start + offset))));
      await inputProgress(inputs.length);
    }

    const timeoutSec = typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
      ? Math.min(60, Math.max(2, args.timeoutSec))
      : 25;

    await stage?.("sandbox_request", { inputCount: inputs.length, inputBytes: total, timeoutSec });
    // Stop waiting before delivery starts. Never repeat a possibly committed upload.
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const renew = () => {
      clearTimeout(timer);
      timer = setTimeout(() => deadline.abort(), 100_000);
    };
    const hard = AbortSignal.timeout(15 * 60_000);
    const requestSignal = AbortSignal.any([...(signal ? [signal] : []), deadline.signal, hard]);
    const progress = async (name: string, bytes: number) => {
      requestSignal.throwIfAborted();
      renew();
      await stage?.(name, { bytes });
    };
    renew();
    const workspaceKey = await this.resultKey(userId,conversationId,runVersion);
    const executed = await this.sandbox.execute({ code, inputs, timeoutSec, progress, workspaceKey, ...(directKey ? {transferOwner:userId} : {}), ...(resultKey ? {resultKey} : {}) }, requestSignal).catch(async error => {
      if (!requestSignal.aborted && resultKey && this.sandbox.readResult && error instanceof AgentCodeSandboxError
          && ["SANDBOX_INVALID_RESPONSE","SANDBOX_UNAVAILABLE"].includes(error.code)) {
        const cached = await this.sandbox.readResult(resultKey,requestSignal,progress,directKey ? userId : undefined).catch(()=>undefined);
        if (cached?.outputFiles.length && !cached.timedOut && cached.exitCode===0) return cached;
      }
      signal?.throwIfAborted();
      if (!deadline.signal.aborted && !hard.aborted) throw error;
      throw new AgentCodeSandboxError("SANDBOX_TRANSFER_TIMEOUT", "沙箱传输长时间无进度或达到总时限，尚未上传文件。请拆成每批1至3张处理。", 504, true);
    }).finally(() => clearTimeout(timer));
    return this.deliver(executed,userId,conversationId,runVersion,invocationId,args,signal,stage,claim,goal);
  }

  private async deliver(executed:CodeSandboxExecutionResult,userId:number,conversationId:number,runVersion:number,
      invocationId:string,args:Record<string,unknown>,signal?:AbortSignal,
      stage?:(name:string,metrics?:Record<string,number|boolean>)=>Promise<void>,claim?:()=>Promise<boolean>,goal?:FileGoal):Promise<SandboxExecutionOutcome> {
    await stage?.("prepare_outputs", { scriptMs: executed.durationMs, exitCode: executed.exitCode ?? -1,
      timedOut: executed.timedOut, outputCount: executed.outputFiles.length, previews: executed.inspectImages.length });
    signal?.throwIfAborted();

    const inspectAttachments = executed.inspectImages.map((img: CodeSandboxInspectImage, index: number) => ({
      id: -(index + 1),
      name: img.name,
      url: img.dataUrl,
      dataUrl: img.dataUrl,
      contentType: img.contentType,
      size: img.size,
    }));

    const checks = new Map<string,FileChecks>();
    let defect = "";
    if (goal && executed.exitCode === 0 && !executed.timedOut) {
      for (const file of executed.outputFiles) {
        signal?.throwIfAborted();
        const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
        const observed = file.bytes ? await inspectOffice(file.name,file.bytes,goal) : undefined;
        if (observed) checks.set(file.name,observed);
        if (!meetsChecks(ext,observed,goal)) {
          defect = ext==="xlsx" ? "未验证到工作表单元格公式，请写入真实公式并回读检查。" : "未验证到可编辑的 Word 表格单元格，请用原生表格重建并回读核对。";
          break;
        }
        if (goal.formats.length===1 && executed.outputFiles.length===1 && !goal.formats.includes(ext)
            && ["csv","tsv","xlsx","docx","pdf","html"].includes(ext)) {
          defect = "用户需要 " + goal.formats[0].toUpperCase() + "，请修正导出格式。";
        }
      }
    }
    const ok = executed.exitCode === 0 && !executed.timedOut && !defect;
    const deliverableOutputs = ok ? executed.outputFiles : [];
    const withheldOutputs = !ok && executed.outputFiles.length > 0;
    const deliveredFiles: SandboxExecutionOutcome["deliveredFiles"] = [];
    const artifactFiles: SandboxArtifactFileEntry[] = [];
    let interruptedUpload: SandboxExecutionOutcome["interruptedUpload"];
    if (deliverableOutputs.length && claim && !await claim().catch(() => false)) {
      throw new AgentCodeSandboxError("DELIVERY_UNCONFIRMED", "工具执行结果暂时无法确认，请先核对操作记录，避免重复操作。", 502, false);
    }
    if (deliverableOutputs.length) await stage?.("upload_outputs", { files: deliverableOutputs.length });
    for (const [index,outFile] of deliverableOutputs.entries()) {
      signal?.throwIfAborted();
      if (outFile.transfer && (!this.direct || !claim)) throw new AgentCodeSandboxError("SANDBOX_INVALID_RESPONSE", "代码沙箱返回结果无效", 502, false);
      const uploaded = await (outFile.transfer ? this.attachments.importSandboxZip({owner:userId,index,
        key:await this.resultKey(userId,conversationId,runVersion,invocationId)},outFile.name,outFile.transfer,signal) : this.attachments.upload(
        userId,
        {
          name: outFile.name,
          type: /\.zip$/i.test(outFile.name) ? "application/zip" : outFile.contentType,
          size: outFile.bytes.byteLength,
          bytes: outFile.bytes,
        },
        signal,
        "sandbox",
      )).catch(async error => {
        signal?.throwIfAborted();
          const status = error instanceof AgentAttachmentError ? error.status : 502;
        await stage?.("output_upload_failed", { status, uploaded: deliveredFiles.length, total: deliverableOutputs.length });
        if (deliveredFiles.length) return null;
        if (status === 415) throw new AgentCodeSandboxError("OUTPUT_FORMAT_REJECTED", "暂不支持该附件格式", status, false);
        throw new AgentCodeSandboxError("OUTPUT_UPLOAD_FAILED", "处理结果上传失败，请核对附件记录后再重试", status, false);
      });
      if (!uploaded) {
        interruptedUpload = {expected:deliverableOutputs.length, failedPosition:deliveredFiles.length + 1};
        break;
      }
      const mediaAssetId = typeof uploaded.mediaAssetId === "number" && uploaded.mediaAssetId > 0
        ? uploaded.mediaAssetId
        : undefined;
      deliveredFiles.push({
        ...(checks.has(outFile.name) ? {checks:checks.get(outFile.name)} : {}),
        name: uploaded.name,
        contentType: uploaded.contentType,
        size: uploaded.size,
        attachmentId: uploaded.id,
        ...(mediaAssetId ? { assetId: mediaAssetId } : {}),
        url: uploaded.url,
      });
      artifactFiles.push({
        path: uploaded.name,
        content: "",
        language: "",
        contentType: uploaded.contentType,
        url: uploaded.url,
        size: uploaded.size,
        attachmentId: uploaded.id,
        ...(mediaAssetId ? { assetId: mediaAssetId } : {}),
      });
      if (deliveredFiles.length < deliverableOutputs.length) {
        await stage?.("output_progress", { completed: deliveredFiles.length, total: deliverableOutputs.length });
      }
    }

    await stage?.("assemble_result", { uploaded: deliveredFiles.length });
    const title = typeof args.artifactTitle === "string" && args.artifactTitle.trim()
      ? args.artifactTitle.trim().slice(0, 60)
      : (artifactFiles[0]?.path ?? "处理结果");
    const summary = typeof args.artifactSummary === "string" && args.artifactSummary.trim()
      ? args.artifactSummary.trim().slice(0, 240)
      : undefined;

    const artifact = artifactFiles.length > 0
      ? {
        id: `sandbox-${conversationId}-${runVersion}-${invocationId}`,
        kind: "document" as const,
        name: title,
        ...(summary ? { summary } : {}),
        entry: artifactFiles[0].path,
        files: artifactFiles,
      }
      : undefined;

    let hint: string;
    if (defect) {
      hint = "文件未发布。" + defect + " 请修正后重新运行。";
    } else if (executed.timedOut) {
      hint = withheldOutputs
        ? "脚本执行超时，SANDBOX_OUTPUT_DIR 中未完成校验的文件未发布；请优化处理范围或分页处理后重试。"
        : "脚本执行超时，请优化处理范围或分页处理后重试。";
    } else if (!ok) {
      hint = withheldOutputs
        ? "脚本退出码非 0（可能未通过回读断言或发生异常），SANDBOX_OUTPUT_DIR 中的未校验文件已拦截未发给用户；请根据 stderr/stdout 修正后重新调用 run_python。"
        : "脚本退出码非 0，请根据 stderr 报错修正 Python 代码后重新调用 run_python。";
    } else if (inspectAttachments.length > 0 && artifactFiles.length === 0) {
      hint = "已向你的视觉上下文注入 SANDBOX_INSPECT_DIR 中的预览图，请仔细观察坐标、字号、底色与排版，继续下一步处理并输出最终文件到 SANDBOX_OUTPUT_DIR。";
    } else if (inspectAttachments.length > 0 && artifactFiles.length > 0) {
      hint = "文件已作为交付卡生成，且预览图已附带到你的视觉上下文：请肉眼核验预览图效果（文字对齐、底色融合、印章/签名保留情况）。若发现瑕疵可再次调用 run_python 修正并重新输出；若效果无误则直接简要告知用户已完成。";
    } else if (artifactFiles.length > 0) {
      hint = "SANDBOX_OUTPUT_DIR 中的文件已作为下载交付卡发给用户；请直接简要总结处理结果，无需重复贴出卡片链接。";
    } else {
      hint = "脚本执行完成（未写入 SANDBOX_OUTPUT_DIR 文件）。如需向用户交付文件，请把结果写入 os.environ['SANDBOX_OUTPUT_DIR']。";
    }

    return {
      ok,
      exitCode: executed.exitCode,
      timedOut: executed.timedOut,
      durationMs: executed.durationMs,
      mountedInputs: executed.mountedInputs,
      stdout: executed.stdout,
      stderr: executed.stderr,
      inspectedImageCount: executed.inspectImages.length,
      inspectedImages: executed.inspectImages.map((img) => ({
        name: img.name,
        contentType: img.contentType,
        size: img.size,
        ...(img.width !== undefined ? { width: img.width } : {}),
        ...(img.height !== undefined ? { height: img.height } : {}),
      })),
      inspectAttachments,
      deliveredFiles,
      ...(interruptedUpload ? {interruptedUpload} : {}),
      ...(artifact ? { artifact } : {}),
      hint,
    };
  }
}
