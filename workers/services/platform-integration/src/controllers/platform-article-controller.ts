import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { CsdnPublicationService } from "../services/csdn-publication-service.js";
import type { JuejinPublicationService } from "../services/juejin-publication-service.js";
import type { WechatMpService } from "../services/wechat-mp-service.js";
import { PlatformCredentialError } from "../services/platform-credential-service.js";

const PATH = /^\/internal\/platform-integration\/articles\/(csdn|juejin|wechat_mp)$/;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

function positiveInteger(raw: string | null, fallback: number, max: number): number | null {
  if (raw === null || raw === "") return fallback;
  if (!/^\d{1,9}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
}

/** Serves the account's own platform articles to the blog console through the service binding. */
export async function handlePlatformArticleRequest(
  request: Request,
  services: { csdn: CsdnPublicationService; juejin: JuejinPublicationService; wechat: WechatMpService },
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(PATH);
  if (!match) return null;
  if (request.method !== "GET" && request.method !== "DELETE") return null;

  try {
    const platform = match[1] as "csdn" | "juejin" | "wechat_mp";
    const userId = positiveInteger(url.searchParams.get("userId"), 0, Number.MAX_SAFE_INTEGER);
    if (userId === null || userId < 1) throw new PlatformCredentialError(400, "站外文章列表参数非法");

    if (request.method === "DELETE") {
      const externalId = url.searchParams.get("externalId")?.trim() ?? "";
      if (!externalId || externalId.length > 200) {
        throw new PlatformCredentialError(400, "站外文章删除参数非法");
      }
      if (platform === "wechat_mp") {
        // 公众号没有可用的删除接口，站内不提供删除。
        throw new PlatformCredentialError(400, "当前公众号不支持站内删除文章");
      }
      if (platform === "csdn") {
        // CSDN 的删除接口不区分草稿与已发布，一个 id 一条命令。
        return jsonResponse(await services.csdn.remove(userId, externalId));
      }
      const kind = url.searchParams.get("kind") === "draft" ? "draft" : "published";
      return jsonResponse(await services.juejin.remove(userId, externalId, kind));
    }

    const size = positiveInteger(url.searchParams.get("size"), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    if (size === null) throw new PlatformCredentialError(400, "站外文章列表参数非法");

    if (platform === "csdn") {
      const page = positiveInteger(url.searchParams.get("cursor"), 1, 100_000);
      if (page === null) throw new PlatformCredentialError(400, "站外文章列表参数非法");
      const result = await services.csdn.listArticles(userId, page, size);
      return jsonResponse({ platform, ...result });
    }

    if (platform === "wechat_mp") {
      // 草稿箱与已发布列表都按条数分页，单页上限按微信自己的 20 截断。
      const kind = url.searchParams.get("kind") === "published" ? "published" : "draft";
      const cursor = url.searchParams.get("cursor") ?? "";
      const pageSize = Math.min(size, 20);
      const result = kind === "draft"
        ? await services.wechat.listDrafts(userId, cursor, pageSize)
        : await services.wechat.listPublished(userId, cursor, pageSize);
      return jsonResponse({ platform, kind, ...result });
    }

    const kind = url.searchParams.get("kind") === "draft" ? "draft" : "published";
    const cursor = url.searchParams.get("cursor") ?? "";
    const result = await services.juejin.listArticles(userId, kind, cursor, size);
    return jsonResponse({ platform, kind, ...result });
  } catch (error) {
    if (error instanceof PlatformCredentialError) {
      return apiError(error.status, error.message, {
        ...(error.code ? { code: error.code } : {}),
      });
    }
    return apiError(503, "站外文章列表暂不可用");
  }
}
