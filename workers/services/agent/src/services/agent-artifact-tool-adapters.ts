import type { DocumentArtifactService } from "./document-artifact-service.js";
import { AgentToolExecutionError, type AgentTool } from "./agent-tool-runtime.js";
import { buildArtifactCard } from "./agent-run-service.js";
import { DOCUMENT_TOOLS } from "./agent-tool-definitions.js";

export function createArtifactTool(documents: DocumentArtifactService | undefined, userId: number, conversationId: number, runVersion: number): AgentTool {
  let delivery = 0;
  return {
    definition: () => ({ name: "emit_artifact", description: "创建文件交付产物", parameters: {}, readOnly: false,
      manifest: { produces: ["docx", "pdf", "csv", "tsv", "html", "svg", "md", "json", "txt", "abc", "musicxml"] } }),
    execute: async (context, input) => {
      context.signal?.throwIfAborted();
      let { artifact } = buildArtifactCard(input, conversationId, runVersion);
      const documentArtifact = artifact as { files: Array<{ path: string; content: string; format?: "docx" | "pdf" }> };
      const files = [];
      const failures: Array<{ path: string; errorCode: string }> = [];
      // Leave time for persisting the card before the pipeline's 90s deadline.
      const deadline = AbortSignal.timeout(80_000);
      const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
      for (const source of documentArtifact.files) {
        context.signal?.throwIfAborted();
        if (!source.format) { files.push(source); continue; }
        try {
          if (!documents) throw new AgentToolExecutionError("DOCUMENT_SERVICE_UNAVAILABLE", "文档服务尚未配置");
          signal.throwIfAborted();
          const uploaded = await documents.create(userId, source.path, source.format, source.content, signal);
          files.push({ ...source, language: "", content: "", contentType: uploaded.contentType, url: uploaded.url, size: uploaded.size, attachmentId: uploaded.id });
        } catch (error) {
          context.signal?.throwIfAborted();
          failures.push({ path: source.path, errorCode: deadline.aborted ? "DOCUMENT_DELIVERY_TIMEOUT"
            : error instanceof AgentToolExecutionError ? error.code : "DOCUMENT_DELIVERY_FAILED" });
        }
      }
      if (!files.length) {
        throw new AgentToolExecutionError("DOCUMENT_DELIVERY_FAILED",
          `文档交付失败：${failures.map(file => `${file.path} (${file.errorCode})`).join("、")}`, true);
      }
      artifact = { ...artifact, id: ++delivery === 1 ? artifact.id : `${artifact.id}-${delivery}`, files,
        entry: files.some(file => file.path === artifact.entry) ? artifact.entry : files[0].path };
      return { ok: true, data: { fileCount: files.length, artifact,
        ...(failures.length ? { failures, partial: true } : {}),
        hint: failures.length ? "部分文件交付失败，已交付成功的文件；请明确告知用户失败的格式，不要声称全部完成。"
          : "文件已经作为交付卡发给用户了，用户可以下载文件。" } };
    },
  };
}

export function createDocumentTools(documents: DocumentArtifactService | undefined, userId: number, conversationId: number, runVersion: number): AgentTool[] {
  const artifact = createArtifactTool(documents, userId, conversationId, runVersion);
  return DOCUMENT_TOOLS.map(definition => ({
    definition: () => ({ ...definition, readOnly: false }),
    execute: async (context, args) => {
      if (!documents) throw new AgentToolExecutionError("DOCUMENT_SERVICE_UNAVAILABLE", "文档服务尚未配置");
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (name.length > 100 || [...name].some(char => char.charCodeAt(0) < 32 || char === String.fromCharCode(47) || char === String.fromCharCode(92))) throw new AgentToolExecutionError("INVALID_INPUT", "文件名无效");
      if (definition.name === "generate_document") {
        if (!name || !["docx", "pdf"].includes(String(args.format)) || typeof args.content !== "string" || !args.content.trim() || args.content.length > 200000) {
          throw new AgentToolExecutionError("INVALID_INPUT", "文档参数无效");
        }
        return artifact.execute(context, { name, kind: "document", format: args.format, files: [{ path: name.replace(/\.[^./\\]+$/, "") + "." + args.format, content: args.content }] });
      }
      if (args.format !== "pdf" || typeof args.attachmentId !== "number" || !Number.isSafeInteger(args.attachmentId) || args.attachmentId < 1) {
        throw new AgentToolExecutionError("INVALID_INPUT", "转换参数无效");
      }
      const file = await documents.convert(userId, args.attachmentId, name || undefined);
      return { ok: true, data: { fileCount: 1, hint: "转换完成，可从交付卡下载。", artifact: {
        id: `document-${conversationId}-${runVersion}-${context.invocationId}`, kind: "document", name: file.name, entry: file.name,
        files: [{ path: file.name, content: "", language: "", contentType: file.contentType, url: file.url, size: file.size, attachmentId: file.id }],
      } } };
    },
  }));
}
