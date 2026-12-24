import { handleRuntimeSettings, resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { createPrivateOssMediaSigner } from "./services/private-oss-media-signer.js";
import { handleAdminReportRequest } from "./controllers/admin-report-controller.js";
import { AdminReportService } from "./services/admin-report-service.js";
import { D1AdminReportMapper } from "./mappers/d1-admin-report-mapper.js";
import { apiError, createBusinessService, type WorkerExecutionContextLike } from "@dinqor/worker-runtime";
import { handlePostLike } from "./controllers/post-like.js";
import { D1PostLikes } from "./mappers/post-like.js";
import { PostLikeService } from "./services/post-like.js";
import { handleBlogPublicRequest } from "./controllers/blog-public-controller.js";
import { handleBlogPostCreationRequest } from "./controllers/blog-post-creation-controller.js";
import { handleExternalPublicationRequest } from "./controllers/external-publication-controller.js";
import { handleContentNotificationRequest } from "./controllers/content-notification-controller.js";
import { handleBlogPlanRequest } from "./controllers/blog-plan-controller.js";
import { handleBlogPlanSeriesRequest } from "./controllers/blog-plan-series-controller.js";
import { handleBlogAgentTaskRequest } from "./controllers/blog-agent-task-controller.js";
import { handleBlogManagementRequest } from "./controllers/blog-management-controller.js";
import { handleEmailReminderRequest } from "./controllers/email-reminder-controller.js";
import { handleDomainRequest } from "./controllers/domain-controller.js";
import { DomainService } from "./services/domain-service.js";
import { D1DomainMapper } from "./mappers/d1-domain-mapper.js";
import { D1DomainProviderMapper } from "./mappers/d1-domain-provider-mapper.js";
import { AesDomainCredentialCipher } from "./mappers/domain-credential-cipher.js";
import { DomainProviderService } from "./services/domain-provider-service.js";
import { handleDomainProviderRequest } from "./controllers/domain-provider-controller.js";
import { handleBlogMediaRequest } from "./controllers/blog-media-controller.js";
import { handleBlogMcpRequest } from "./controllers/blog-mcp-controller.js";
import type { ContentEnvironment } from "./interfaces/content-environment.js";
import { D1BlogPublicMapper } from "./mappers/d1-blog-public-mapper.js";
import { D1BlogPostCreationMapper } from "./mappers/d1-blog-post-creation-mapper.js";
import { D1ContentPublicationMapper } from "./mappers/d1-content-publication-mapper.js";
import { D1ContentNotificationMapper } from "./mappers/d1-content-notification-mapper.js";
import { D1BlogPlanMapper } from "./mappers/d1-blog-plan-mapper.js";
import { D1BlogPlanSeriesMapper } from "./mappers/d1-blog-plan-series-mapper.js";
import { D1BlogAgentTaskMapper } from "./mappers/d1-blog-agent-task-mapper.js";
import { D1BlogManagementMapper } from "./mappers/d1-blog-management-mapper.js";
import { D1EmailReminderMapper } from "./mappers/d1-email-reminder-mapper.js";
import { D1BlogMediaMapper } from "./mappers/d1-blog-media-mapper.js";
import { OssBlogMediaMapper } from "./mappers/oss-blog-media-mapper.js";
import { PlatformReminderMailMapper } from "./mappers/platform-reminder-mail-mapper.js";
import { CoreEmailReminderBillingMapper } from "./mappers/core-email-reminder-billing-mapper.js";
import { CoreBlogPlanMaterialMapper } from "./mappers/core-blog-plan-material-mapper.js";
import { CoreBlogPlanTopicMapper } from "./mappers/core-blog-plan-topic-mapper.js";
import { CoreBlogPlanModelMapper } from "./mappers/core-blog-plan-model-mapper.js";
import { OssArticleContentMapper } from "./mappers/oss-article-content-mapper.js";
import { PlatformIntegrationPublicationMapper } from "./mappers/platform-integration-publication-mapper.js";
import { PlatformArticleService } from "./services/platform-article-service.js";
import { BlogPublicService } from "./services/blog-public-service.js";
import { ExternalPublicationService } from "./services/external-publication-service.js";
import { BlogPostCreationService } from "./services/blog-post-creation-service.js";
import { ContentNotificationService } from "./services/content-notification-service.js";
import { BlogPlanService } from "./services/blog-plan-service.js";
import { BlogPlanSeriesService } from "./services/blog-plan-series-service.js";
import { BlogPlanExecutionService } from "./services/blog-plan-execution-service.js";
import { BlogAgentTaskService } from "./services/blog-agent-task-service.js";
import { BlogManagementService } from "./services/blog-management-service.js";
import { EmailReminderService } from "./services/email-reminder-service.js";
import { BlogMediaService } from "./services/blog-media-service.js";
import { BlogMcpService } from "./services/blog-mcp-service.js";
import { handleHotTopicsRequest } from "./controllers/hot-topics-controller.js";
import { topicResearch } from "./mappers/topic-research-mapper.js";
import { HotTopicsService } from "./services/hot-topics-service.js";
import { D1HotTopicsMapper } from "./mappers/d1-hot-topics-mapper.js";
import { HttpHotTopicsSource } from "./mappers/hot-topics-source-mapper.js";

const PUBLIC_MEDIA_PATH = "/api/public/blog/media/";

function createHotTopicsService(env: ContentEnvironment): HotTopicsService {
  return new HotTopicsService(
    new D1HotTopicsMapper(env.DB),
    new HttpHotTopicsSource({
      aggregatorUrl: env.HOT_TOPICS_AGGREGATOR_URL,
      xBearer: env.HOT_TOPICS_X_BEARER, xWoeid: env.HOT_TOPICS_X_WOEID,
      youtubeKey: env.HOT_TOPICS_YOUTUBE_KEY, youtubeRegion: env.HOT_TOPICS_YOUTUBE_REGION,
    }),
    { enabled: env.HOT_TOPICS_ENABLED === "true", research: topicResearch(env.DB, env.TOPIC_AI, env.HOT_TOPICS_PEER_FEED_URL) },
  );
}

function createBlogMediaService(env: ContentEnvironment): BlogMediaService {
  return new BlogMediaService(new D1BlogMediaMapper(env.DB), new OssBlogMediaMapper(env));
}

const contentService = createBusinessService<ContentEnvironment>("content-automation", async (request, env, context) => {

  const runtimeResponse = await handleRuntimeSettings(request, env, "content-automation");
  if (runtimeResponse) return runtimeResponse;
  try { env = await resolveRuntimeSettings(env, "content-automation"); } catch (error) { console.error("content-automation runtime settings resolution failed", error instanceof Error ? error.message : "unknown error"); return apiError(503, "Runtime settings are unavailable"); }
  const adminReport = await handleAdminReportRequest(request,
    new AdminReportService(new D1AdminReportMapper(env.DB)));
  if (adminReport) return adminReport;
  const providerRepository = new D1DomainProviderMapper(env.DB);
  const providerResponse = await handleDomainProviderRequest(request,new DomainProviderService(providerRepository,new AesDomainCredentialCipher(env.MASTER_ENCRYPTION_KEY)));
  if (providerResponse) return providerResponse;
  const domainResponse = await handleDomainRequest(request,
    new DomainService(new D1DomainMapper(env.DB), new PlatformReminderMailMapper(env),providerRepository));
  if (domainResponse) return domainResponse;
  const contentReader = new OssArticleContentMapper(env);
  const postCreationService = new BlogPostCreationService(
    new D1BlogPostCreationMapper(env.DB), contentReader,
  );
  const creationResponse = await handleBlogPostCreationRequest(request, postCreationService);
  if (creationResponse) return creationResponse;

  const privateOssMediaSigner = createPrivateOssMediaSigner(env);
  const blogManagementServiceForMcp = new BlogManagementService(
    new D1BlogManagementMapper(env.DB),
    contentReader,
    undefined,
    privateOssMediaSigner.signUrl,
    privateOssMediaSigner.signContent,
  );
  const publicationService = new ExternalPublicationService(
    new D1ContentPublicationMapper(env.DB),
    contentReader,
    new PlatformIntegrationPublicationMapper(env),
    undefined,
    privateOssMediaSigner,
  );
  const blogMcpResponse = await handleBlogMcpRequest(
    request, new BlogMcpService(postCreationService, blogManagementServiceForMcp, new D1BlogMediaMapper(env.DB), publicationService, new D1BlogPublicMapper(env.DB)),
  );
  if (blogMcpResponse) return blogMcpResponse;

  const publicationResponse = await handleExternalPublicationRequest(request, publicationService);
  if (publicationResponse) return publicationResponse;

  const notifications = new ContentNotificationService(new D1ContentNotificationMapper(env.DB));
  const notificationResponse = await handleContentNotificationRequest(request, notifications);
  if (notificationResponse) return notificationResponse;

  const blogMedia = createBlogMediaService(env);
  const mediaResponse = await handleBlogMediaRequest(request, blogMedia, env.CONTENT_MEDIA_PUBLIC_BASE_URL);
  if (mediaResponse) return mediaResponse;

  const planMapper = new D1BlogPlanMapper(env.DB);
  const planMaterials = new CoreBlogPlanMaterialMapper(env);
  const plans = new BlogPlanService(planMapper, {
    materials: planMaterials,
    topics: new CoreBlogPlanTopicMapper(env),
  });
  const series = new BlogPlanSeriesService(new D1BlogPlanSeriesMapper(env.DB), plans, planMapper);
  const seriesResponse = await handleBlogPlanSeriesRequest(request, series);
  if (seriesResponse) return seriesResponse;
  const planExecution = new BlogPlanExecutionService(
    planMapper,
    new CoreBlogPlanModelMapper(env),
    postCreationService,
    publicationService,
    notifications,
    planMaterials,
  );
  const planResponse = await handleBlogPlanRequest(request, plans, planExecution, context);
  if (planResponse) return planResponse;

  const fetchCoreProfiles = async (body: Record<string, unknown>) => {
    const coreOrigin = env.CORE_SERVICE_URL?.trim();
    const coreToken = env.CORE_SERVICE_TOKEN?.trim();
    if (!coreOrigin || !coreToken) return [];
    const response = await fetch(new URL("/internal/core/v1/users/public-profiles", coreOrigin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dinqor-service-token": coreToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return [];
    const payload = await response.json() as {
      profiles?: Array<{
        userId: number;
        handle: string;
        name: string;
        avatar: string | null;
        bio?: string | null;
        email?: string | null;
        tier?: string | null;
        verified?: boolean;
      }>;
    };
    return payload.profiles ?? [];
  };
  const loadAuthorProfiles = async (userIds: number[]) => {
    const map = new Map<number, {
      userId: number;
      handle: string;
      name: string;
      avatar: string | null;
      bio: string | null;
      email: string | null;
      tier: string | null;
      verified: boolean;
    }>();
    if (userIds.length === 0) return map;
    for (const item of await fetchCoreProfiles({ userIds })) {
      if (typeof item.userId === "number" && typeof item.name === "string") {
        map.set(item.userId, {
          userId: item.userId,
          handle: item.handle || String(item.userId),
          name: item.name,
          avatar: item.avatar ?? null,
          bio: item.bio ?? null,
          email: item.email ?? null,
          tier: item.tier ?? null,
          verified: Boolean(item.verified),
        });
      }
    }
    return map;
  };
  const resolveAuthorByHandle = async (handle: string) => {
    const list = await fetchCoreProfiles({ handle });
    const item = list[0];
    if (!item || typeof item.userId !== "number") return null;
    return {
      userId: item.userId,
      handle: item.handle || handle,
      name: item.name,
      avatar: item.avatar ?? null,
      bio: item.bio ?? null,
      email: item.email ?? null,
      tier: item.tier ?? null,
      verified: Boolean(item.verified),
    };
  };
  const likeResponse = await handlePostLike(request, new PostLikeService(new D1PostLikes(env.DB)));
  if (likeResponse) return likeResponse;
  const blogPublicService = new BlogPublicService(
    new D1BlogPublicMapper(env.DB),
    contentReader,
    undefined,
    privateOssMediaSigner.signUrl,
    privateOssMediaSigner.signContent,
    loadAuthorProfiles,
    resolveAuthorByHandle,
  );
  const blogManagementService = blogManagementServiceForMcp;
  const platformArticleService = new PlatformArticleService(
    new D1BlogManagementMapper(env.DB),
    new PlatformIntegrationPublicationMapper(env),
  );
  const managementResponse = await handleBlogManagementRequest(
    request, blogManagementService, platformArticleService,
  );
  if (managementResponse) return managementResponse;

  const reminderService = new EmailReminderService(
    new D1EmailReminderMapper(env.DB),
    new PlatformReminderMailMapper(env),
    new CoreEmailReminderBillingMapper(env),
    {
      senderEmail: env.MAIL_FROM,
      minimumLeadSeconds: Number(env.EMAIL_REMINDER_MINIMUM_LEAD_SECONDS) || 30,
      displayZone: env.EMAIL_REMINDER_DISPLAY_ZONE || "Asia/Shanghai",
    },
  );
  const reminderResponse = await handleEmailReminderRequest(request, reminderService);
  if (reminderResponse) return reminderResponse;

  const blogAgentTasks = new BlogAgentTaskService(
    new D1BlogAgentTaskMapper(env.DB),
    new CoreBlogPlanModelMapper(env),
    postCreationService,
    blogPublicService,
    contentReader,
  );
  const blogAgentResponse = await handleBlogAgentTaskRequest(request, env, blogAgentTasks, context);
  if (blogAgentResponse) return blogAgentResponse;
  const hotTopicsResponse = await handleHotTopicsRequest(request, createHotTopicsService(env));
  if (hotTopicsResponse) return hotTopicsResponse;
  return handleBlogPublicRequest(request, blogPublicService, {
    miniappArticlesEnabled: env.CONTENT_MINIAPP_ARTICLES_ENABLED !== "false",
  });
});

interface ScheduledControllerLike {
  scheduledTime: number;
  cron: string;
  noRetry(): void;
}

export default {
  async fetch(request: Request, env: ContentEnvironment, context: WorkerExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith(PUBLIC_MEDIA_PATH)) {
      try {
        env = await resolveRuntimeSettings(env, "content-automation");
      } catch (error) {
        console.error("content-automation runtime settings resolution failed", error instanceof Error ? error.message : "unknown error");
        return apiError(503, "Runtime settings are unavailable");
      }
      const response = await handleBlogMediaRequest(
        request, createBlogMediaService(env), env.CONTENT_MEDIA_PUBLIC_BASE_URL,
      );
      if (response) return response;
    }
    return contentService.fetch(request, env, context);
  },
  async scheduled(
    controller: ScheduledControllerLike,
    env: ContentEnvironment,
    context?: WorkerExecutionContextLike,
  ): Promise<void> {
    env = await resolveRuntimeSettings(env, "content-automation");
    const repo = new D1BlogPlanMapper(env.DB);
    const materials = new CoreBlogPlanMaterialMapper(env);
    const contentReader = new OssArticleContentMapper(env);
    const posts = new BlogPostCreationService(new D1BlogPostCreationMapper(env.DB), contentReader);
    const publication = new ExternalPublicationService(
      new D1ContentPublicationMapper(env.DB),
      contentReader,
      new PlatformIntegrationPublicationMapper(env),
    );
    const notifications = new ContentNotificationService(new D1ContentNotificationMapper(env.DB));
    const planExecution = new BlogPlanExecutionService(
      repo, new CoreBlogPlanModelMapper(env), posts, publication, notifications, materials,
    );
    const reminders = new EmailReminderService(
      new D1EmailReminderMapper(env.DB),
      new PlatformReminderMailMapper(env),
      new CoreEmailReminderBillingMapper(env),
      {
        senderEmail: env.MAIL_FROM,
        minimumLeadSeconds: Number(env.EMAIL_REMINDER_MINIMUM_LEAD_SECONDS) || 30,
        displayZone: env.EMAIL_REMINDER_DISPLAY_ZONE || "Asia/Shanghai",
      },
    );
    const runLowFrequencyCleanup =
      typeof controller.scheduledTime !== "number" ||
      Math.floor(controller.scheduledTime / 60_000) % 10 === 0;
    const work = Promise.all([
      runLowFrequencyCleanup
        ? new D1BlogPublicMapper(env.DB).cleanupExpiredViewDedup(new Date(controller.scheduledTime).toISOString())
        : Promise.resolve(),
      planExecution.processDue(controller.scheduledTime),
      reminders.processDue(new Date(controller.scheduledTime)),
      new DomainService(new D1DomainMapper(env.DB), new PlatformReminderMailMapper(env),new D1DomainProviderMapper(env.DB)).processDue(new Date(controller.scheduledTime)),
      runLowFrequencyCleanup
        ? notifications.cleanupExpiredStreams(controller.scheduledTime)
        : Promise.resolve(),
      // 今日爆款选题：默认关闭；开启后由刷新名额保证每 10 分钟至多抓取一次。
      createHotTopicsService(env).refreshIfDue(),
    ]);
    if (context) context.waitUntil(work);
    else await work;
  },
};
