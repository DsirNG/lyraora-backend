import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { PlatformCredentialError } from "../services/platform-credential-service.js";
import type { SaveWechatMpConfigInput, WechatMpService } from "../services/wechat-mp-service.js";

const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_PUBLICATION_BYTES = 4 * 1024 * 1024;
const MAX_WEBHOOK_BYTES = 64 * 1024;

function parseUserId(value: string | null): number | null {
  if (!value || !/^[1-9]\d{0,17}$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function optionalString(value: unknown, maxLength: number): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.length <= maxLength);
}

function optionalStringArray(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value)
    && value.length <= 50 && value.every((tag) => typeof tag === "string" && tag.length <= 200));
}

async function readBoundedText(request: Request, maxBytes: number, tooLargeMessage: string): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    throw new PlatformCredentialError(413, tooLargeMessage);
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new PlatformCredentialError(413, tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PlatformCredentialError(400, "请求内容格式不正确");
  }
}

function success(data: unknown): Response {
  const response = jsonResponse({ code: 200, message: "success", data });
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function handleWechatMpRequest(
  request: Request,
  service: WechatMpService,
): Promise<Response | null> {
  const url = new URL(request.url);

  if (url.pathname === "/api/publishing/wechat_mp/config" && (request.method === "GET" || request.method === "PUT")) {
    const owner = parseUserId(request.headers.get("x-user-id"));
    if (!owner) return apiError(401, "未登录或登录已过期");
    try {
      if (request.method === "GET") {
        return success(await service.getConfig(owner, url.origin));
      }
      const raw = await readBoundedText(request, MAX_CONFIG_BYTES, "请求内容过大");
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = asObject(JSON.parse(raw));
      } catch {
        return apiError(400, "请求内容格式不正确");
      }
      if (!parsed || typeof parsed.appId !== "string"
        || !optionalString(parsed.appSecret, 128)
        || !optionalString(parsed.accountNickname, 120)
        || !optionalString(parsed.accountType, 32)
        || !optionalString(parsed.integrationMode, 32)
        || !optionalString(parsed.publishAction, 32)
        || !optionalString(parsed.callbackToken, 64)
        || !optionalString(parsed.encodingAesKey, 64)
        || !optionalString(parsed.autoReplyText, 800)
        || !optionalString(parsed.aiReplyPrompt, 1200)
        || (parsed.aiReplyEnabled !== undefined && typeof parsed.aiReplyEnabled !== "boolean")
        || (parsed.clearEncodingAesKey !== undefined && typeof parsed.clearEncodingAesKey !== "boolean")
        || (parsed.verify !== undefined && typeof parsed.verify !== "boolean")) {
        return apiError(400, "微信公众号配置参数格式不正确");
      }
      const input: SaveWechatMpConfigInput = {
        appId: parsed.appId,
        appSecret: typeof parsed.appSecret === "string" ? parsed.appSecret : undefined,
        accountNickname: typeof parsed.accountNickname === "string" ? parsed.accountNickname : null,
        accountType: typeof parsed.accountType === "string" ? parsed.accountType : undefined,
        integrationMode: typeof parsed.integrationMode === "string" ? parsed.integrationMode : undefined,
        publishAction: typeof parsed.publishAction === "string" ? parsed.publishAction : undefined,
        callbackToken: typeof parsed.callbackToken === "string" ? parsed.callbackToken : undefined,
        encodingAesKey: typeof parsed.encodingAesKey === "string" ? parsed.encodingAesKey : undefined,
        clearEncodingAesKey: parsed.clearEncodingAesKey === true,
        autoReplyText: typeof parsed.autoReplyText === "string" ? parsed.autoReplyText : null,
        aiReplyEnabled: typeof parsed.aiReplyEnabled === "boolean" ? parsed.aiReplyEnabled : undefined,
        aiReplyPrompt: parsed.aiReplyPrompt === null ? null
          : typeof parsed.aiReplyPrompt === "string" ? parsed.aiReplyPrompt : undefined,
        verify: parsed.verify === true,
      };
      return success(await service.saveConfig(owner, input, url.origin));
    } catch (error) {
      if (error instanceof PlatformCredentialError) return apiError(error.status, error.message);
      return apiError(503, "微信公众号配置服务暂不可用");
    }
  }

  const webhookMatch = url.pathname.match(/^\/api\/wechat-mp\/webhook\/([^/]+)$/);
  if (webhookMatch && (request.method === "GET" || request.method === "POST")) {
    const appId = decodeURIComponent(webhookMatch[1]!);
    const signature = url.searchParams.get("signature");
    const timestamp = url.searchParams.get("timestamp");
    const nonce = url.searchParams.get("nonce");
    try {
      if (request.method === "GET") {
        const echostr = await service.verifyWebhookHandshake(
          appId, signature, timestamp, nonce, url.searchParams.get("echostr"),
        );
        return new Response(echostr, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const rawXml = await readBoundedText(request, MAX_WEBHOOK_BYTES, "微信回调消息过大");
      const reply = await service.handleWebhookMessage(appId, signature, timestamp, nonce, rawXml);
      return new Response(reply, {
        status: 200,
        headers: {
          "content-type": reply.startsWith("<xml>") ? "application/xml; charset=utf-8" : "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    } catch (error) {
      if (error instanceof PlatformCredentialError) return apiError(error.status, error.message);
      return apiError(503, "微信公众号消息回调暂不可用");
    }
  }

  const syncMatch = url.pathname.match(/^\/internal\/platform-integration\/blog-posts\/([1-9]\d{0,17})\/sync\/wechat_mp$/);
  if (syncMatch && request.method === "POST") {
    try {
      const postId = Number(syncMatch[1]);
      const raw = await readBoundedText(request, MAX_PUBLICATION_BYTES, "站外同步文章载荷过大");
      let body: Record<string, unknown> | null = null;
      try {
        body = asObject(JSON.parse(raw));
      } catch {
        throw new PlatformCredentialError(400, "站外同步请求格式不正确");
      }
      const post = asObject(body?.post);
      if (!Number.isSafeInteger(postId) || !body || !post
        || body.postId !== postId
        || typeof body.userId !== "number" || !Number.isSafeInteger(body.userId) || body.userId < 1
        || (post.id !== undefined && post.id !== null
          && (typeof post.id !== "number" || !Number.isSafeInteger(post.id) || post.id !== postId))
        || typeof post.title !== "string" || !post.title.trim() || post.title.length > 300
        || typeof post.content !== "string" || !post.content.trim()
        || !optionalString(post.summary, 2_000)
        || !optionalString(post.category, 200)
        || !optionalString(post.categoryName, 200)
        || !optionalString(post.coverImage, 2_000)
        || !optionalStringArray(post.tags)
        || !optionalString(body.existingExternalId, 200)) {
        throw new PlatformCredentialError(400, "站外同步文章载荷非法");
      }
      return jsonResponse(await service.publish({
        userId: body.userId,
        postId,
        title: post.title,
        summary: typeof post.summary === "string" ? post.summary : "",
        content: post.content,
        category: typeof post.categoryName === "string" ? post.categoryName
          : typeof post.category === "string" ? post.category : null,
        coverImage: typeof post.coverImage === "string" ? post.coverImage : null,
        tags: Array.isArray(post.tags) ? post.tags as string[] : [],
        existingDraftMediaId: typeof body.existingExternalId === "string" ? body.existingExternalId : null,
      }));
    } catch (error) {
      if (error instanceof PlatformCredentialError) {
        return apiError(error.status, error.message, { outcomeUnknown: error.outcomeUnknown });
      }
      return apiError(503, "微信公众号发布服务暂不可用", { outcomeUnknown: true });
    }
  }

  return null;
}
