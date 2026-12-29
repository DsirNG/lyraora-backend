import { MAX_MESSAGE_ATTACHMENTS } from "../interfaces/agent-message-limits.js";
import type {
  AgentAttachmentModelContext,
  AgentAttachmentRecord,
  AgentAttachmentReference,
  AgentAttachmentRepository,
  AgentAttachmentStorage,
  AgentModelAttachment,
} from "../interfaces/agent-attachment.js";
import type { AgentMediaAssetPort } from "../interfaces/agent-media-asset-port.js";
import type { AgentDocumentConverter } from "../interfaces/agent-document-converter.js";
import { AttachmentTextError, canExtractAttachmentText, extractAttachmentText } from "./agent-attachment-text.js";

const MAX_BYTES = 20 * 1024 * 1024;
/** Prompt budget for extracted attachment text: one long document fits, multiple files cannot flood the context. */
export const MODEL_TEXT_BUDGET = { perFile: 30_000, total: 60_000 };
const MAX_NAME_LENGTH = 255;
export const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav", "aac", "ogg", "opus", "flac", "webm"]);
const AUDIO_MIME_TYPES = new Set([
  "audio/mpeg", "audio/mp3", "audio/mp4", "audio/x-m4a", "audio/m4a", "audio/wav", "audio/x-wav",
  "audio/wave", "audio/aac", "audio/x-aac", "audio/ogg", "audio/opus", "audio/flac", "audio/x-flac", "audio/webm",
]);
const ALLOWED_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "pdf", "txt", "md", "json", "html", "xml", "doc", "docx",
  "rtf", "odt", "ppt", "pptx", "csv", "xls", "xlsx", "tsv", "java", "js", "jsx", "ts", "tsx", "py", "css",
  ...AUDIO_EXTENSIONS,
]);

export function isAudioAttachment(name: string, contentType: string): boolean {
  const mime = contentType.toLowerCase().split(";")[0].trim();
  if (mime.startsWith("audio/") || AUDIO_MIME_TYPES.has(mime)) return true;
  const dot = name.trim().lastIndexOf(".");
  if (dot < 0) return false;
  return AUDIO_EXTENSIONS.has(name.trim().slice(dot + 1).toLowerCase());
}

export class AgentAttachmentError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "AgentAttachmentError";
  }
}

function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export class AgentAttachmentService {
  constructor(
    private readonly repository: AgentAttachmentRepository,
    private readonly storage: AgentAttachmentStorage,
    private readonly mediaAssets?: AgentMediaAssetPort,
    private readonly converter?: AgentDocumentConverter,
  ) {}

  async upload(userId: number, file: { name: string; type: string; size: number; bytes: Uint8Array }, signal?: AbortSignal, origin?: "sandbox" | "storybook"): Promise<AgentAttachmentReference> {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new AgentAttachmentError("用户身份无效", 401);
    if (file.size <= 0 || file.bytes.byteLength !== file.size) throw new AgentAttachmentError("附件不能为空");
    if (file.size > MAX_BYTES) throw new AgentAttachmentError("单个附件不能超过20MB", 413);
    const name = file.name.trim().slice(0, MAX_NAME_LENGTH) || "attachment";
    const extension = name.toLowerCase().split(".").at(-1) ?? "";
    const movie = origin === "storybook" && extension === "mp4" && file.type === "video/mp4";
    const sandboxZip = origin === "sandbox" && extension === "zip" && file.type === "application/zip";
    // Managed storage owns the purpose whitelist; retain defaults for legacy OSS.
    if (!name.includes(".") || !/^[a-z0-9]{1,20}$/.test(extension)
      || (!this.storage.usesConfiguredFileRules && !movie && !sandboxZip && !ALLOWED_EXTENSIONS.has(extension))) {
      throw new AgentAttachmentError("暂不支持该附件格式");
    }
    const contentType = file.type.trim().slice(0, 120) || "application/octet-stream";
    let objectKey = `${userId}/${crypto.randomUUID()}.${extension}`;
    let stage = "oss-write";
    let objectWritten = false;
    let metadataCreated = false;
    let mediaAssetId: number | null = null;
    try {
      let imageUrl: string | undefined;
      // Content owns image bytes and lifecycle. Reuse its one upload instead of
      // copying the image into Agent OSS and then uploading it a second time.
      if (contentType.toLowerCase().startsWith("image/") && this.mediaAssets) {
        stage = "media-asset";
        const asset = await this.mediaAssets.uploadImage(userId, name, contentType, file.bytes);
        mediaAssetId = asset.id;
        imageUrl = asset.url;
        objectKey = `content-media/${asset.id}`;
      } else {
        const managedKey = await this.storage.write(objectKey, file.bytes, contentType, signal, name);
        if (managedKey) objectKey = managedKey;
        objectWritten = true;
      }
      signal?.throwIfAborted();
      stage = "metadata";
      const row = await this.repository.create({ userId, objectKey, name, contentType, size: file.size, mediaAssetId });
      if (!row) throw new Error("Agent attachment metadata insert failed");
      metadataCreated = true;
      stage = "signed-read-url";
      return await this.reference(row, userId, imageUrl, { currentBucketOnly: true });
    } catch (error) {
      console.error("Agent attachment upload failed", {
        stage,
        error: error instanceof Error ? error.name : "UnknownError",
      });
      if (!metadataCreated && mediaAssetId !== null && this.mediaAssets) {
        try { await this.mediaAssets.deleteAsset(userId, mediaAssetId); } catch { /* Keep the original failure. */ }
      }
      if (!metadataCreated && objectWritten) {
        try { await this.storage.delete(objectKey); } catch { /* Keep the original failure. */ }
      }
      throw error;
    }
  }

  /** Domestic storage owns generation and upload; Worker receives verified metadata only. */
  async stageSandboxInput(scope:import('../interfaces/agent-code-sandbox.js').TransferScope,
      input:{attachmentId:number}|{mediaKey:string;size?:number;contentType:string},signal?:AbortSignal) {
    signal?.throwIfAborted();
    if (!this.storage.stageInput) return null;
    let source, expected, name = "";
    if ("attachmentId" in input) {
      const row = await this.repository.findOwned(scope.owner,input.attachmentId);
      if (!row) throw new AgentAttachmentError("附件不存在或不属于当前用户",404);
      const prefix = `storage:${scope.owner}:`;
      if (!row.objectKey.startsWith(prefix)) return null;
      source = {fileId:row.objectKey.slice(prefix.length)};
      expected = row;
      name = row.name;
    } else {
      source = {mediaKey:input.mediaKey};
      expected = input;
    }
    signal?.throwIfAborted();
    const staged = await this.storage.stageInput(scope,source,signal);
    if (!staged) return null;
    if (staged.contentType !== expected.contentType || (expected.size !== undefined && staged.transfer.size !== expected.size))
      throw new AgentAttachmentError("附件内容不完整",502);
    return {...staged,name};
  }

  async importSandboxZip(scope:import('../interfaces/agent-code-sandbox.js').TransferScope,name:string,
      transfer:import('../interfaces/agent-code-sandbox.js').TransferReceipt,signal?:AbortSignal) {
    signal?.throwIfAborted();
    if (!this.storage.importZip || !/\.zip$/i.test(name)) throw new AgentAttachmentError("暂不支持该附件格式",415);
    const file = await this.storage.importZip(scope,name,transfer,signal);
    const row = await this.repository.create({userId:scope.owner,...file,mediaAssetId:null});
    if (!row) throw new AgentAttachmentError("附件记录保存失败",503);
    return this.reference(row,scope.owner);
  }

  async generateManagedDocument(userId: number, name: string, format: "docx" | "pdf", content: string, signal?: AbortSignal): Promise<AgentAttachmentReference | null> {
    if (!this.storage.generateDocument) return null;
    if (!Number.isSafeInteger(userId) || userId < 1) throw new AgentAttachmentError("用户身份无效", 401);
    signal?.throwIfAborted();
    const file = await this.storage.generateDocument(userId, name, format, content, signal);
    // Persist the stable file ID before resolving a temporary URL. Failed URL resolution
    // must not delete an object referenced by durable attachment metadata.
    const row = await this.repository.create({ userId, ...file, mediaAssetId: null });
    if (!row) {
      try { await this.storage.delete(file.objectKey); } catch { /* Storage audit retains the orphan. */ }
      throw new AgentAttachmentError("附件记录保存失败", 503);
    }
    return this.reference(row, userId);
  }

  /** Reads the caller's owned attachment bytes (documents and images); browser clients never need an OSS URL. */
  async readOwned(userId: number, attachmentId: number, signal?: AbortSignal) {
    return this.readOwnedBytes(userId, attachmentId, signal);
  }

  /** Streams owner-verified attachment bytes directly to the HTTP response to avoid multi-copy Worker memory spikes on large files. */
  async readOwnedStream(userId: number, attachmentId: number, signal?: AbortSignal): Promise<
    | { body: ReadableStream<Uint8Array>; size: number; name: string; contentType: string }
    | { bytes: Uint8Array; size: number; name: string; contentType: string }
  > {
    signal?.throwIfAborted();
    const row = await this.repository.findOwned(userId, attachmentId);
    if (!row) throw new AgentAttachmentError("附件不存在或不属于当前用户", 404);
    if (row.size <= 0 || row.size > MAX_BYTES) throw new AgentAttachmentError("附件大小无效", 413);
    if (!row.objectKey.startsWith("content-media/") && typeof this.storage.openReadStream === "function") {
      const body = await this.storage.openReadStream(row.objectKey, row.size, signal);
      return { body, size: row.size, name: row.name, contentType: row.contentType };
    }
    const file = await this.readOwnedBytes(userId, attachmentId, signal);
    return { bytes: file.bytes, size: file.bytes.byteLength, name: file.name, contentType: file.contentType };
  }

  /** Reads owner-verified bytes for any attachment (documents, PDFs, spreadsheets, or images) for isolated sandbox execution. */
  async readOwnedBytes(userId: number, attachmentId: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const row = await this.repository.findOwned(userId, attachmentId);
    if (!row) throw new AgentAttachmentError("附件不存在或不属于当前用户", 404);
    if (row.size <= 0 || row.size > MAX_BYTES) throw new AgentAttachmentError("附件大小无效", 413);
    if (!row.objectKey.startsWith("content-media/")) {
      const bytes = await this.storage.read(row.objectKey, row.size);
      if (bytes.byteLength !== row.size) throw new AgentAttachmentError("附件内容不完整", 502);
      return { bytes, name: row.name, contentType: row.contentType };
    }
    const ref = await this.reference(row, userId);
    const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
    const res = await fetch(ref.url, { redirect: "follow", signal: fetchSignal });
    if (!res.ok || !res.body) throw new AgentAttachmentError("附件内容不完整", 502);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_BYTES) throw new AgentAttachmentError("附件大小无效", 413);
    return { bytes: buf, name: row.name, contentType: row.contentType };
  }

  /** Resolve metadata before reading or converting; converter caches by original content hash. */
  async previewOwned(userId: number, attachmentId: number) {
    const row = await this.repository.findOwned(userId, attachmentId);
    if (!row) throw new AgentAttachmentError("附件不存在或不属于当前用户", 404);
    const extension = /\.(docx?)$/i.exec(row.name)?.[1].toLowerCase() as "doc" | "docx" | undefined;
    if (!extension || row.objectKey.startsWith("content-media/")) throw new AgentAttachmentError("暂不支持该附件格式", 400);
    if (row.size < 1 || row.size > MAX_BYTES) throw new AgentAttachmentError("附件大小无效", 413);
    if (!this.converter) throw new AgentAttachmentError("文档转换服务尚未配置", 503);
    const bytes = await this.storage.read(row.objectKey, row.size);
    if (bytes.byteLength !== row.size) throw new AgentAttachmentError("附件内容不完整", 502);
    const pdf = await this.converter.convert(bytes, extension);
    return { bytes: pdf, name: row.name.replace(/\.docx?$/i, ".pdf"), contentType: "application/pdf" };
  }

  async resolveOwned(userId: number, references: unknown[]): Promise<AgentAttachmentReference[]> {
    if (references.length > MAX_MESSAGE_ATTACHMENTS) throw new AgentAttachmentError("每条消息最多支持" + MAX_MESSAGE_ATTACHMENTS + "个附件");
    const ids: number[] = [];
    for (const reference of references) {
      const value = reference && typeof reference === "object" && !Array.isArray(reference)
        ? (reference as Record<string, unknown>).id : reference;
      const id = positiveId(value);
      if (!id) throw new AgentAttachmentError("附件信息无效");
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) return [];
    const rows = await this.repository.findOwnedMany(userId, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    if (ids.some((id) => !byId.has(id))) throw new AgentAttachmentError("附件不存在或不属于当前用户", 404);
    return Promise.all(ids.map((id) => this.reference(byId.get(id)!, userId)));
  }

  /**
   * Resolves owned attachments together with the text the model will actually receive.
   *
   * `ids` must be ordered by priority (newest first): the shared character budget is spent in
   * that order, so the document the user just uploaded is never starved by an older one.
   * Extraction failures never fail the turn; they are reported so the prompt can say so.
   */
  async resolveForModel(userId: number, ids: number[], budget = MODEL_TEXT_BUDGET, overflow?: Map<number, string>): Promise<AgentModelAttachment[]> {
    if (ids.length === 0) return [];
    const rows = await this.repository.findOwnedMany(userId, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    if (ids.some((id) => !byId.has(id))) throw new AgentAttachmentError("附件不存在或不属于当前用户", 404);
    // Avoid holding ten 20 MB downloads in the same Worker isolate at once.
    const extracted: Awaited<ReturnType<AgentAttachmentService["extractForModel"]>>[] = [];
    for (const id of ids) extracted.push(await this.extractForModel(byId.get(id)!));
    let remaining = budget.total;
    return Promise.all(ids.map(async (id, index) => {
      const row = byId.get(id)!;
      const reference = await this.reference(row, userId);
      const result = extracted[index];
      if (result.kind !== "text") return { ...reference, model: result };
      let allowance = Math.min(budget.perFile, remaining);
      if (allowance < result.text.length || (overflow && result.chars > result.text.length)) {
        if (/[\uD800-\uDBFF]/.test(result.text.charAt(allowance - 1))) allowance--;
        overflow?.set(id, result.text);
      }
      if (allowance <= 0) return { ...reference, model: { kind: "file" as const, chars: result.chars, reason: "budget_exhausted" as const } };
      remaining -= Math.min(allowance, result.text.length);
      return {
        ...reference,
        model: { kind: "text" as const, text: result.text.slice(0, allowance), chars: result.chars, truncated: result.chars > allowance },
      };
    }));
  }

  // The initial extraction is capped. Only re-open an owned document if the requested
  // page or literal search goes beyond that prefix. Never cache full documents in the turn.
  async readSourceText(userId: number, id: number, signal?: AbortSignal): Promise<string> {
    const file = await this.readOwnedBytes(userId, id, signal);
    return (await extractAttachmentText(file.name, file.contentType, file.bytes, Number.MAX_SAFE_INTEGER)).text;
  }

  private async extractForModel(row: AgentAttachmentRecord): Promise<
    { kind: "image" } | { kind: "audio" } | { kind: "file"; reason: NonNullable<AgentAttachmentModelContext["reason"]> } | { kind: "text"; text: string; chars: number }
  > {
    if (row.contentType.toLowerCase().startsWith("image/")) return { kind: "image" };
    if (!row.objectKey.startsWith("content-media/") && isAudioAttachment(row.name, row.contentType)) {
      return { kind: "audio" };
    }
    if (!canExtractAttachmentText(row.name, row.contentType) || row.objectKey.startsWith("content-media/")) {
      return { kind: "file", reason: "unsupported_format" };
    }
    let bytes: Uint8Array;
    try {
      if (row.size < 1 || row.size > MAX_BYTES || typeof this.storage.read !== "function") throw new Error("read");
      bytes = await this.storage.read(row.objectKey, row.size);
      if (bytes.byteLength !== row.size) throw new Error("incomplete");
    } catch {
      return { kind: "file", reason: "read_failed" };
    }
    try {
      const { text, chars } = await extractAttachmentText(row.name, row.contentType, bytes);
      return { kind: "text", text, chars };
    } catch (error) {
      return { kind: "file", reason: error instanceof AttachmentTextError ? error.reason : "corrupt_document" };
    }
  }

  async refreshStored(userId: number, value: unknown): Promise<AgentAttachmentReference[]> {
    return (await this.refreshStoredMany(userId, [value]))[0] ?? [];
  }

  async refreshStoredMany(userId: number, values: unknown[]): Promise<AgentAttachmentReference[][]> {
    const idsByValue = values.map((value) => Array.isArray(value)
      ? value.map((item) => item && typeof item === "object" && !Array.isArray(item)
        ? positiveId((item as Record<string, unknown>).id) : null).filter((id): id is number => id !== null).slice(0, MAX_MESSAGE_ATTACHMENTS)
      : []);
    const ids = [...new Set(idsByValue.flat())].slice(0, 500);
    if (ids.length === 0) return values.map(() => []);
    const rows = await this.repository.findOwnedMany(userId, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const references = new Map<number, AgentAttachmentReference>();
    // History can omit unavailable links, but must never fall back to stored URLs.
    const failures = { media: 0, storage: 0 };
    await Promise.all(ids.map(async (id) => {
      const row = byId.get(id);
      if (!row) return;
      try {
        references.set(id, await this.reference(row, userId));
      } catch {
        if (row.objectKey.startsWith("content-media/")) failures.media++;
        else failures.storage++;
      }
    }));
    if (failures.media || failures.storage) {
      console.warn("agent.history.attachment-refresh-failed", failures);
    }
    return idsByValue.map((valueIds) => valueIds.flatMap((id) => {
      const reference = references.get(id);
      return reference ? [reference] : [];
    }));
  }

  private async reference(row: { id: number; objectKey: string; name: string; contentType: string; size: number; mediaAssetId?: number | null }, userId: number, uploadedUrl?: string, storageOptions?: { currentBucketOnly?: boolean }) {
    let url = uploadedUrl;
    if (!url && row.objectKey.startsWith("content-media/")) {
      if (!row.mediaAssetId || !this.mediaAssets) throw new Error("Content media reference is unavailable");
      const asset = await this.mediaAssets.findOwned(userId, row.mediaAssetId);
      if (!asset) throw new AgentAttachmentError("附件不存在或不属于当前用户", 404);
      url = asset.url;
    }
    return {
      id: row.id,
      url: url ?? await this.storage.signedReadUrl(row.objectKey, storageOptions),
      name: row.name,
      contentType: row.contentType,
      size: row.size,
      ...(row.mediaAssetId && row.mediaAssetId > 0 ? { mediaAssetId: row.mediaAssetId } : {}),
    };
  }
}
