import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { AgentCodeSandboxPort } from "../interfaces/agent-code-sandbox.js";
import { AgentCodeSandboxError } from "../mappers/http-code-sandbox-mapper.js";
import type { AgentAuthService } from "../services/agent-auth-service.js";

const SANDBOX_SMOKE_CODE = [
  "import os, pathlib, fitz",
  "doc = fitz.open()",
  "page = doc.new_page(width=320, height=140)",
  "serif = os.environ.get('SANDBOX_FONT_SERIF') or ''",
  "if serif and os.path.isfile(serif):",
  "    page.insert_text((24, 60), 'DinQorAI 沙箱自检 2026年09月30日', fontsize=13, fontfile=serif, fontname='cjk')",
  "else:",
  "    page.insert_text((24, 60), 'DinQorAI Sandbox OK 2026-09-30', fontsize=13)",
  "out = pathlib.Path(os.environ['SANDBOX_OUTPUT_DIR']) / 'sandbox-self-test.pdf'",
  "doc.subset_fonts()",
  "doc.save(str(out), garbage=3, deflate=True)",
  "pix = page.get_pixmap(dpi=120)",
  "pix.save(str(pathlib.Path(os.environ['SANDBOX_INSPECT_DIR']) / 'preview.png'))",
  "print('ok')",
].join("\n");

/** Verifies saved sandbox endpoint, isolation info, PyMuPDF rendering, and CJK font availability. */
export async function handleAdminCodeSandboxRequest(
  request: Request,
  sandbox: AgentCodeSandboxPort,
  auth: AgentAuthService,
): Promise<Response | null> {
  const match = new URL(request.url).pathname.match(/^\/api\/admin\/code-sandbox\/(info|test)$/);
  if (!match) return null;
  const admin = await auth.currentAdminUserId(request);
  if (admin instanceof Response) return admin;
  if (request.method !== (match[1] === "info" ? "GET" : "POST")) {
    return apiError(405, "请求方法不支持");
  }
  try {
    if (match[1] === "info") {
      return jsonResponse({ code: 200, message: "success", data: await sandbox.info() });
    }
    const result = await sandbox.execute({ code: SANDBOX_SMOKE_CODE, timeoutSec: 15 });
    const pdf = result.outputFiles.find((file) => file.contentType === "application/pdf");
    if (result.exitCode !== 0 || !pdf?.bytes) {
      return apiError(502, "代码沙箱返回结果无效");
    }
    const buffer = new ArrayBuffer(pdf.bytes.byteLength);
    new Uint8Array(buffer).set(pdf.bytes);
    return new Response(buffer, {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="code-sandbox-test.pdf"',
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AgentCodeSandboxError) {
      return apiError(error.status, error.message);
    }
    return apiError(503, "代码沙箱暂不可用，请稍后重试");
  }
}
