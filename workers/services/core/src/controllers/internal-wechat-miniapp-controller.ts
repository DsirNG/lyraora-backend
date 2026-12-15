import { apiError, jsonResponse } from "@dinqor/worker-runtime";

const MAX_BODY_BYTES = 4096;
const SAFE_MINIAPP_PAGE = /^[A-Za-z0-9_/-]{1,128}$/;

export interface TrialEntryQrProvider {
  createTrialEntryQr(page?: string): Promise<string | null>;
}

export async function handleInternalWechatMiniappRequest(
  request: Request,
  qrProvider: TrialEntryQrProvider,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== "/internal/v1/wechat/miniapp/trial-qrcode") return null;
  if (request.method !== "POST") return apiError(405, "Method Not Allowed");

  let page = "pages/main/index";
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    return apiError(413, "请求内容过大");
  }
  if (raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return apiError(400, "请求内容格式不正确");
      }
      const candidate = (parsed as Record<string, unknown>).page;
      if (candidate !== undefined) {
        if (
          typeof candidate !== "string" ||
          !SAFE_MINIAPP_PAGE.test(candidate.trim()) ||
          candidate.trim().startsWith("/") ||
          candidate.includes("..")
        ) {
          return apiError(400, "小程序页面路径不合法");
        }
        page = candidate.trim();
      }
    } catch {
      return apiError(400, "请求内容格式不正确");
    }
  }

  const qrcodeDataUrl = await qrProvider.createTrialEntryQr(page);
  if (!qrcodeDataUrl) {
    return apiError(503, "体验版小程序码自动生成失败，请确认已在管理端配置微信小程序 AppSecret");
  }
  return jsonResponse({ code: 200, message: "success", data: { qrcodeDataUrl } });
}
