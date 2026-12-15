import {
  apiError,
  healthResponse,
  readyResponse,
  serviceDiagnosticsResponse,
  verifyServiceRequestToken,
  type D1Binding,
  type ServiceEnvironment,
} from "@dinqor/worker-runtime";
import {
  handleRuntimeSettings,
  resolveRuntimeSettings,
} from "@dinqor/worker-runtime/settings";
import { handlePreviewRequest } from "./controllers/preview-controller.js";
import { D1PreviewMapper } from "./mappers/d1-preview-mapper.js";
import { OssPreviewStorageMapper, type PreviewOssEnvironment } from "./mappers/oss-preview-storage-mapper.js";
import { PreviewService } from "./services/preview-service.js";

interface PreviewEnvironment extends ServiceEnvironment, PreviewOssEnvironment {
  DB: D1Binding;
  INTERNAL_SERVICE_TOKEN?: string;
  BLOG_HTML_PREVIEW_STORAGE_MODE?: string;
  BLOG_HTML_PREVIEW_PAGE_URL_PATTERN?: string;
  BLOG_HTML_PREVIEW_FRAME_ANCESTORS?: string;
  BLOG_HTML_PREVIEW_TTL_SECONDS?: string;
  BLOG_HTML_PREVIEW_MAX_CODE_BYTES?: string;
  BLOG_HTML_PREVIEW_RATE_LIMIT_MAX_REQUESTS?: string;
  BLOG_HTML_PREVIEW_RATE_LIMIT_WINDOW_SECONDS?: string;
}

function isPublicSandboxRead(method: string, pathname: string): boolean {
  return method === "GET" && (pathname === "/raw" || pathname === "/raw/"
    || /^\/blog-html\/[^/]+\/raw\/?$/.test(pathname));
}

function createService(env: PreviewEnvironment, acceptedToken?: string): PreviewService {
  return new PreviewService(
    new D1PreviewMapper(env.DB),
    new OssPreviewStorageMapper(env),
    {
      internalServiceToken: acceptedToken ?? env.INTERNAL_SERVICE_TOKEN,
      storageMode: env.BLOG_HTML_PREVIEW_STORAGE_MODE,
      pageUrlPattern: env.BLOG_HTML_PREVIEW_PAGE_URL_PATTERN,
      frameAncestors: env.BLOG_HTML_PREVIEW_FRAME_ANCESTORS,
      ttlSeconds: env.BLOG_HTML_PREVIEW_TTL_SECONDS,
      maxCodeBytes: env.BLOG_HTML_PREVIEW_MAX_CODE_BYTES,
      rateLimitMaxRequests: env.BLOG_HTML_PREVIEW_RATE_LIMIT_MAX_REQUESTS,
      rateLimitWindowSeconds: env.BLOG_HTML_PREVIEW_RATE_LIMIT_WINDOW_SECONDS,
    },
  );
}

export default {
  async fetch(request: Request, env: PreviewEnvironment): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return healthResponse("bloghtml-preview");
    }
    if (request.method === "GET" && url.pathname === "/readyz") {
      return readyResponse("bloghtml-preview", env.DB);
    }

    if (isPublicSandboxRead(request.method, url.pathname)) {
      try {
        env = await resolveRuntimeSettings(env, "bloghtml-preview");
      } catch {
        return apiError(503, "预览服务暂不可用");
      }
      return handlePreviewRequest(request, createService(env), env.INTERNAL_SERVICE_TOKEN);
    }

    const receivedToken = request.headers.get("x-dinqor-service-token");
    if (!(await verifyServiceRequestToken(receivedToken, "bloghtml-preview", env))) {
      return apiError(401, "Service authentication required");
    }
    if (request.method === "GET" && url.pathname === "/internal/admin/diagnostics") {
      return serviceDiagnosticsResponse("bloghtml-preview", env);
    }
    const runtimeResponse = await handleRuntimeSettings(request, env, "bloghtml-preview");
    if (runtimeResponse) return runtimeResponse;
    try {
      env = await resolveRuntimeSettings(env, "bloghtml-preview");
    } catch {
      return apiError(503, "预览服务暂不可用");
    }
    return handlePreviewRequest(
      request,
      createService(env, receivedToken ?? undefined),
      receivedToken ?? undefined,
    );
  },

  async scheduled(_controller: unknown, env: PreviewEnvironment): Promise<void> {
    env = await resolveRuntimeSettings(env, "bloghtml-preview");
    await createService(env).cleanup();
  },
};
