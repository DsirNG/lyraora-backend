import type { AgentAttachmentReference } from "../interfaces/agent-attachment.js";
import { AgentAttachmentService } from "./agent-attachment-service.js";
import { parseDocumentMarkdown } from "./document-markdown.js";
import { renderWord } from "./document-word-renderer.js";
import { loadDocumentFont, renderPdf } from "./document-pdf-renderer.js";
import type { AgentDocumentService } from "../interfaces/agent-document-converter.js";
import { AgentAttachmentError } from "./agent-attachment-service.js";
import { AgentToolExecutionError } from "./agent-tool-runtime.js";

export class DocumentArtifactError extends AgentToolExecutionError {
  constructor(readonly stage: "generate" | "upload", readonly status?: number) {
    super(stage === "generate" ? "DOCUMENT_GENERATION_FAILED" : "DOCUMENT_UPLOAD_FAILED",
      stage === "generate" ? "文档生成失败，请稍后重试" : "文档存储失败，请稍后重试",
      status === undefined || status === 429 || status >= 500);
  }
}

/** Generate complete, structured documents before publishing their attachment metadata. */
export class DocumentArtifactService {
  constructor(private readonly attachments: AgentAttachmentService, private readonly fontLoader = loadDocumentFont,
    private readonly remote?: AgentDocumentService) {}

  async create(userId: number, name: string, format: "docx" | "pdf", content: string, signal?: AbortSignal): Promise<AgentAttachmentReference> {
    signal?.throwIfAborted();
    // Local validation errors retain their actionable message; only adapter failures are normalized.
    const blocks = parseDocumentMarkdown(content);
    let stage: "generate" | "upload" = "generate";
    let size: number | undefined;
    const startedAt = Date.now();
    try {
      const managed = await this.attachments.generateManagedDocument?.(userId,
        name.replace(/\.[^./\\]+$/, "") + "." + format, format, content, signal);
      if (managed) return managed;
      const bytes = this.remote ? await this.remote.generate(content, format, name.replace(/\.[^./\\]+$/, "").slice(0, 200), signal)
        : format === "docx" ? await renderWord(blocks) : await renderPdf(blocks, await this.fontLoader());
      size = bytes.byteLength;
      signal?.throwIfAborted();
      console.info("agent.document.generated", { format, bytes: size, elapsedMs: Date.now() - startedAt });
      stage = "upload";
      const filename = `${name.replace(/\.[^./\\]+$/, "")}.${format}`;
      const result = await this.attachments.upload(userId, { name: filename,
        type: format === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : "application/pdf",
        size, bytes }, signal);
      console.info("agent.document.completed", { format, bytes: size, elapsedMs: Date.now() - startedAt });
      return result;
    } catch (error) {
      const status = error instanceof AgentAttachmentError ? error.status : undefined;
      console.error("agent.document.failed", { stage, format, bytes: size, status,
        errorName: error instanceof Error ? error.name : "UnknownError", elapsedMs: Date.now() - startedAt });
      signal?.throwIfAborted();
      // Preserve stage without leaking converter responses, storage URLs or credentials.
      throw new DocumentArtifactError(stage, status);
    }
  }

  async convert(userId: number, attachmentId: number, name?: string): Promise<AgentAttachmentReference> {
    if (!Number.isSafeInteger(attachmentId) || attachmentId < 1) throw new AgentAttachmentError("附件信息无效");
    const file = await this.attachments.previewOwned(userId, attachmentId);
    const filename = name ? name.replace(/\.[^./\\]+$/, "") + ".pdf" : file.name;
    return this.attachments.upload(userId, { name: filename, type: file.contentType, size: file.bytes.byteLength, bytes: file.bytes });
  }
}
