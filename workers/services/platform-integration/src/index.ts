import { handleRuntimeSettings, resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { handleAdminMailRequest } from "./controllers/admin-mail-controller.js";
import { MailSettingsService } from "./services/mail-settings-service.js";
import { D1MailSettingsMapper } from "./mappers/d1-mail-settings-mapper.js";
import { handleMiniprogramReleaseRequest } from "./controllers/miniprogram-release-controller.js";
import { MiniprogramReleaseService } from "./services/miniprogram-release-service.js";
import { D1MiniprogramReleaseMapper } from "./mappers/d1-miniprogram-release-mapper.js";
import { HttpGitHubWorkflowDispatcher } from "./mappers/github-actions-dispatch-mapper.js";
import { CoreTrialQrcodeMapper } from "./mappers/core-trial-qrcode-mapper.js";
import { apiError, createBusinessService } from "@dinqor/worker-runtime";
import { handlePlatformConnectionRequest } from "./controllers/platform-connection-controller.js";
import { PlatformConnectionService } from "./services/platform-connection-service.js";
import { handleCsdnPublicationRequest } from "./controllers/csdn-publication-controller.js";
import { handlePlatformArticleRequest } from "./controllers/platform-article-controller.js";
import { handleWechatMpRequest } from "./controllers/wechat-mp-controller.js";
import { handlePlatformBlogSyncRequest } from "./controllers/platform-blog-sync-controller.js";
import { handleInternalPublicationRequest } from "./controllers/platform-internal-publication-controller.js";
import {
  publicationReadinessResponse,
  type CloudPublishingPlatform,
} from "./services/platform-publishing-readiness.js";
import { mcpServerFlags } from "./interfaces/mcp-platform-catalog.js";
import { handlePlatformCredentialRequest } from "./controllers/platform-credential-controller.js";
import { handleMcpOAuthRequest } from "./controllers/mcp-oauth-controller.js";
import { handleMcpTransportRequest } from "./controllers/mcp-transport-controller.js";
import { handlePlatformFileRequest, handlePublicPlatformImageRequest } from "./controllers/platform-file-controller.js";
import { handleJuejinCatalogRequest } from "./controllers/juejin-catalog-controller.js";
import { handleJuejinPublicationRequest } from "./controllers/juejin-publication-controller.js";
import { handleVerificationMailRequest } from "./controllers/verification-mail-controller.js";
import { handleTransactionalMailRequest } from "./controllers/transactional-mail-controller.js";
import type { PlatformEnvironment } from "./interfaces/platform-environment.js";
import { D1PlatformCredentialMapper } from "./mappers/d1-platform-credential-mapper.js";
import { D1McpOAuthMapper } from "./mappers/d1-mcp-oauth-mapper.js";
import { AgentMcpMapper, ContentMcpMapper, CoreMcpBillingMapper } from "./mappers/content-mcp-mapper.js";
import { ContentBlogPublicationMapper } from "./mappers/content-blog-publication-mapper.js";
import { D1JuejinCatalogMapper } from "./mappers/d1-juejin-catalog-mapper.js";
import { D1PlatformFileMapper } from "./mappers/d1-platform-file-mapper.js";
import { AliyunPlatformFileStorageMapper } from "./mappers/aliyun-platform-file-storage-mapper.js";
import { CsdnPublicationMapper } from "./mappers/csdn-publication-mapper.js";
import { JuejinCatalogMapper } from "./mappers/juejin-catalog-mapper.js";
import { ResendVerificationMailMapper } from "./mappers/resend-verification-mail-mapper.js";
import { ResendTransactionalMailMapper } from "./mappers/resend-transactional-mail-mapper.js";
import { PlatformCredentialService } from "./services/platform-credential-service.js";
import { PlatformBlogSyncService } from "./services/platform-blog-sync-service.js";
import { PlatformExtensionAuthorizationService } from "./services/platform-extension-authorization-service.js";
import { D1PlatformExtensionAuthorizationMapper } from "./mappers/d1-platform-extension-authorization-mapper.js";
import { McpOAuthService } from "./services/mcp-oauth-service.js";
import { PlatformMcpService } from "./services/platform-mcp-service.js";
import { PlatformFileService } from "./services/platform-file-service.js";
import { JuejinCatalogService } from "./services/juejin-catalog-service.js";
import { JuejinPublicationService } from "./services/juejin-publication-service.js";
import { CsdnPublicationService } from "./services/csdn-publication-service.js";
import { PictureDraftLedger } from "./mappers/d1-picture-draft-mapper.js";
import { WechatMpService } from "./services/wechat-mp-service.js";
import { WechatMpPublicationMapper } from "./mappers/wechat-mp-publication-mapper.js";
import { D1WechatMpWebhookMapper } from "./mappers/d1-wechat-mp-webhook-mapper.js";
import { CoreWechatAiReplyMapper } from "./mappers/core-wechat-ai-reply-mapper.js";
import { VerificationMailService } from "./services/verification-mail-service.js";
import { TransactionalMailService } from "./services/transactional-mail-service.js";

const INTERNAL_SYNC_PATH =
  /^\/internal\/platform-integration\/blog-posts\/[1-9]\d{0,17}\/sync\/(csdn|juejin|wechat_mp)$/;

/**
 * 同步回调在进入各平台控制器之前统一过平台级门禁。
 *
 * <p>CSDN 与掘金各有专用控制器，先于通用控制器命中同一条路径，所以门禁放在分发之前，
 * 不能只留在通用控制器里。取消同步（DELETE）不受发布停用影响：那是清理动作，
 * 停用发布不应该连带把已经发出去的文章锁在平台上。</p>
 */
function internalPublicationReadiness(request: Request, env: PlatformEnvironment): Response | null {
  if (request.method !== "POST") return null;
  const match = new URL(request.url).pathname.match(INTERNAL_SYNC_PATH);
  if (!match) return null;
  return publicationReadinessResponse(env, match[1] as CloudPublishingPlatform);
}

async function deterministicPicturePreviewId(
  userId: number,
  appId: string,
  title: string,
  caption: string,
  assetIds: number[],
): Promise<string> {
  const payload = JSON.stringify({ v: 1, userId, appId, title, caption, assetIds });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const platformWorker = createBusinessService<PlatformEnvironment>("platform-integration", async (request, env) => {
  const runtimeResponse = await handleRuntimeSettings(request, env, "platform-integration");
  if (runtimeResponse) return runtimeResponse;
  try { env = await resolveRuntimeSettings(env, "platform-integration"); } catch (error) { console.error("platform-integration runtime settings resolution failed", error instanceof Error ? error.message : "unknown error"); return apiError(503, "Runtime settings are unavailable"); }

  const mailSettings = new MailSettingsService(new D1MailSettingsMapper(env.DB), env);
  const adminMail = await handleAdminMailRequest(request, mailSettings);
  if (adminMail) return adminMail;
  const miniprogramRelease = await handleMiniprogramReleaseRequest(
    request,
    new MiniprogramReleaseService(
      new D1MiniprogramReleaseMapper(env.DB),
      new HttpGitHubWorkflowDispatcher(),
      env,
      new CoreTrialQrcodeMapper(env),
    ),
  );
  if (miniprogramRelease) return miniprogramRelease;
  const credentialService = new PlatformCredentialService(
    new D1PlatformCredentialMapper(env.DB), env.PLATFORM_CREDENTIAL_ENCRYPTION_KEY,
  );
  const publicBlogSync = await handlePlatformBlogSyncRequest(
    request,
    new PlatformBlogSyncService(new ContentBlogPublicationMapper(env)),
  );
  if (publicBlogSync) return publicBlogSync;
  const extensionAuthorizationService = new PlatformExtensionAuthorizationService(
    new D1PlatformExtensionAuthorizationMapper(env.DB), credentialService,
  );
  const wechatWebhooks = new D1WechatMpWebhookMapper(env.DB);
  const wechatMpService = new WechatMpService(
    credentialService,
    new WechatMpPublicationMapper(env),
    wechatWebhooks,
    env,
    new CoreWechatAiReplyMapper(env),
  );
  const mcpOAuthService = new McpOAuthService(new D1McpOAuthMapper(env.DB), env);
  const coreMcp = new CoreMcpBillingMapper(env);
  const contentMcp = new ContentMcpMapper(env);
  const agentMcp = new AgentMcpMapper(env);
  const wechatPictureMcp = {
    async syncPictureDraft(input: { userId: number; title: string; caption: string; assetIds: number[]; force?: boolean }) {
      const target = await wechatMpService.pictureTarget(input.userId);
      const previewId = input.force === true
        ? crypto.randomUUID()
        : await deterministicPicturePreviewId(input.userId, target.appId, input.title, input.caption, input.assetIds);
      const externalId = await wechatMpService.syncPicture(
        {
          userId: input.userId,
          previewId,
          appId: target.appId,
          title: input.title,
          caption: input.caption,
          assetIds: input.assetIds,
        },
        new PictureDraftLedger(env.DB),
      );
      return {
        externalId,
        delivery: "draft" as const,
        articleType: "newspic" as const,
        appId: target.appId,
        nickname: target.nickname,
        imageCount: input.assetIds.length,
      };
    },
  };
  const mcpService = new PlatformMcpService(
    contentMcp,
    contentMcp,
    coreMcp,
    credentialService,
    mcpServerFlags(env as unknown as Record<string, unknown>),
    agentMcp,
    wechatPictureMcp,
    contentMcp,
    {
      recipient: (userId, event) => coreMcp.recipient(userId, event),
      send: (userId, body) => contentMcp.sendNotification(userId, body),
    },
  );
  const mcpTransport = await handleMcpTransportRequest(request, mcpOAuthService, mcpService);
  if (mcpTransport) return mcpTransport;
  const oauth = await handleMcpOAuthRequest(request, env, mcpOAuthService);
  if (oauth) return oauth;
  const wechatMpResponse = await handleWechatMpRequest(request, wechatMpService);
  if (wechatMpResponse) return wechatMpResponse;

  const credentials = await handlePlatformCredentialRequest(
    request, env, credentialService, extensionAuthorizationService, wechatWebhooks,
  );
  if (credentials) return credentials;
  const connection = await handlePlatformConnectionRequest(request,
    new PlatformConnectionService(
      credentialService,
      new URL(request.url).pathname.includes("/juejin/") ? new JuejinCatalogMapper(env) : new CsdnPublicationMapper(env),
      wechatMpService,
    ));
  if (connection) return connection;

  const fileService = new PlatformFileService(
    new D1PlatformFileMapper(env.DB),
    new AliyunPlatformFileStorageMapper(env),
    { accessUrl: env.PLATFORM_FILE_ACCESS_URL },
  );
  const files = await handlePlatformFileRequest(request, env, fileService);
  if (files) return files;

  const configuredFreshness = Number(env.JUEJIN_CATALOG_FRESHNESS_HOURS ?? 24);
  const catalogService = new JuejinCatalogService(
    credentialService,
    new D1JuejinCatalogMapper(env.DB),
    new JuejinCatalogMapper(env),
    Number.isSafeInteger(configuredFreshness) && configuredFreshness >= 1 && configuredFreshness <= 720
      ? configuredFreshness : 24,
  );
  const catalog = await handleJuejinCatalogRequest(request, catalogService);
  if (catalog) return catalog;

  const publicationService = new JuejinPublicationService(credentialService, catalogService, new JuejinCatalogMapper(env));
  const readinessBlocked = internalPublicationReadiness(request, env);
  if (readinessBlocked) return readinessBlocked;
  const publication = await handleJuejinPublicationRequest(request, publicationService);
  if (publication) return publication;

  const csdnPublicationService = new CsdnPublicationService(
    credentialService, new CsdnPublicationMapper(env),
  );
  const csdnPublication = await handleCsdnPublicationRequest(request, csdnPublicationService);
  if (csdnPublication) return csdnPublication;

  const internalPublication = await handleInternalPublicationRequest(request, env, {
    csdn: csdnPublicationService,
    juejin: publicationService,
    wechat: wechatMpService,
  });
  if (internalPublication) return internalPublication;

  const platformArticles = await handlePlatformArticleRequest(request, {
    csdn: csdnPublicationService,
    juejin: publicationService,
    wechat: wechatMpService,
  });
  if (platformArticles) return platformArticles;

  const mailPath = new URL(request.url).pathname;
  const managedMail = mailPath === "/internal/platform-integration/mail/reminder"
    || mailPath === "/internal/mail/verification-code";
  let mailEnv = env;
  if (managedMail) {
    try { mailEnv = { ...env, ...await mailSettings.runtime() }; }
    catch { return apiError(503, "邮件配置暂不可用"); }
  }
  const mailService = new VerificationMailService(new ResendVerificationMailMapper(mailEnv, managedMail ? mailSettings : undefined));
  const reminderMail = new TransactionalMailService(new ResendTransactionalMailMapper(mailEnv, managedMail ? mailSettings : undefined));
  const reminderMailResponse = await handleTransactionalMailRequest(request, env, reminderMail);
  if (reminderMailResponse) return reminderMailResponse;
  return handleVerificationMailRequest(request, mailService);
}, async (request, env) => {
  try {
    env = await resolveRuntimeSettings(env, "platform-integration");
  } catch (error) {
    console.error("platform-integration runtime settings resolution failed", error instanceof Error ? error.message : "unknown error");
    return apiError(503, "Runtime settings are unavailable");
  }
  const fileService = new PlatformFileService(
    new D1PlatformFileMapper(env.DB),
    new AliyunPlatformFileStorageMapper(env),
  );
  return handlePublicPlatformImageRequest(request, fileService);
});

interface ScheduledControllerLike {
  scheduledTime: number;
  cron: string;
  noRetry(): void;
}

interface ScheduledContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  ...platformWorker,
  async scheduled(
    controller: ScheduledControllerLike,
    env: PlatformEnvironment,
    context?: ScheduledContextLike,
  ): Promise<void> {
    env = await resolveRuntimeSettings(env, "platform-integration");
    const now = new Date(controller.scheduledTime).toISOString();
    const work = Promise.all([
      new D1McpOAuthMapper(env.DB).cleanupExpired(now),
      new PlatformExtensionAuthorizationService(
        new D1PlatformExtensionAuthorizationMapper(env.DB),
        new PlatformCredentialService(new D1PlatformCredentialMapper(env.DB), env.PLATFORM_CREDENTIAL_ENCRYPTION_KEY),
      ).cleanupExpired(),
    ]);
    if (context) context.waitUntil(work);
    else await work;
  },
};
