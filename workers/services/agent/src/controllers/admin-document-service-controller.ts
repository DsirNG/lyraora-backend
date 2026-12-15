import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { AgentDocumentService } from "../interfaces/agent-document-converter.js";
import type { AgentAuthService } from "../services/agent-auth-service.js";
import { AgentAttachmentError } from "../services/agent-attachment-service.js";

/** Tests saved configuration only; credentials and probe files never enter storage or responses as text. */
export async function handleAdminDocumentServiceRequest(request: Request, service: AgentDocumentService, auth: AgentAuthService): Promise<Response | null> {
  const match = new URL(request.url).pathname.match(/^\/api\/admin\/document-service\/(info|test-docx|test-pdf)$/);
  if (!match) return null;
  const admin = await auth.currentAdminUserId(request);
  if (admin instanceof Response) return admin;
  if (request.method !== (match[1] === "info" ? "GET" : "POST")) return apiError(405, "请求方法不支持");
  try {
    if (match[1] === "info") return jsonResponse({ code: 200, message: "success", data: await service.info() });
    const format = match[1] === "test-docx" ? "docx" : "pdf";
    const bytes = await service.generate("# 文档服务测试 / Document service test\n\n中文与 English **bold** content.\n\n1. Word generation\n2. PDF conversion\n\n| Format | Status |\n| --- | --- |\n| DOCX / PDF | OK |", format, "Document service test");
    const buffer = new ArrayBuffer(bytes.byteLength); new Uint8Array(buffer).set(bytes);
    return new Response(buffer, { headers: {
      "content-type": format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename="document-service-test.${format}"`,
      "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    } });
  } catch (error) {
    if (error instanceof AgentAttachmentError) return apiError(error.status, error.message);
    return apiError(503, "文档转换暂不可用，请稍后重试");
  }
}
