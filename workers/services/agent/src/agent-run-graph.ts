import { storybookRenderer } from "./mappers/storybook-renderer.js";
import { scultaBinding } from "./mappers/sculta-mapper.js";
import { resolveBootstrapEnvironment } from "@dinqor/worker-runtime/settings";
import { AgentModelMeter } from "./services/agent-model-meter.js";
import { redispatchPending } from "./services/agent-run-outbox.js";
import { executionPolicy } from "./services/agent-execution-policy.js";
import { WechatPictureMapper } from "./mappers/wechat-picture-mapper.js";
import { GalleryStore } from "./services/agent-gallery.js";
import { AgentAttachmentService } from "./services/agent-attachment-service.js";
import { AgentCodeSandboxService } from "./services/agent-code-sandbox-service.js";
import { AgentContentToolsService } from "./services/agent-content-tools-service.js";
import { AgentImageService } from "./services/agent-image-service.js";
import { AgentMcpService } from "./services/agent-mcp-service.js";
import { AgentMemoryService } from "./services/agent-memory-service.js";
import { AgentPlanService } from "./services/agent-plan-service.js";
import { AgentPluginCredentialCipher } from "./services/agent-plugin-credential-cipher.js";
import { AgentPluginOAuthService } from "./services/agent-plugin-oauth-service.js";
import { AgentPluginService } from "./services/agent-plugin-service.js";
import { AgentRecitationService } from "./services/agent-recitation-service.js";
import { AgentRunService } from "./services/agent-run-service.js";
import { AgentSelfLearningService } from "./services/agent-self-learning-service.js";
import { AgentSkillService } from "./services/agent-skill-service.js";
import { AgentToolApprovalService } from "./services/agent-tool-approval-service.js";
import { AgentAudioService } from "./services/agent-audio-service.js";
import { resolveTencentAsrPort } from "./mappers/tencent-asr-mapper.js";
import { AgentWeatherService } from "./services/agent-weather-service.js";
import { AgentWebResearchService } from "./services/agent-web-research-service.js";
import { AgentWebSettingsService } from "./services/agent-web-settings-service.js";
import { DocumentArtifactService } from "./services/document-artifact-service.js";
import { PresentationMaterialService } from "./services/presentation-material-service.js";
import { ContentAgentBlogAgentMapper } from "./mappers/content-agent-blog-agent-mapper.js";
import { ContentAgentMediaMapper } from "./mappers/content-agent-media-mapper.js";
import { ContentAgentPublicationMapper } from "./mappers/content-agent-publication-mapper.js";
import { ContentAgentToolsMapper } from "./mappers/content-agent-tools-mapper.js";
import { CoreAgentBillingMapper } from "./mappers/core-agent-billing-mapper.js";
import { CoreAgentImageModelMapper } from "./mappers/core-agent-image-model-mapper.js";
import { CoreAgentRecitationMapper } from "./mappers/core-agent-recitation-mapper.js";
import { CoreModelGatewayMapper } from "./mappers/core-model-gateway-mapper.js";
import { D1AgentAttachmentMapper } from "./mappers/d1-agent-attachment-mapper.js";
import { D1AgentMcpMapper } from "./mappers/d1-agent-mcp-mapper.js";
import { AgentProjectService } from "./services/agent-project-service.js";
import { D1ProjectMapper } from "./mappers/d1-project-mapper.js";
import { D1AgentUserPreferencesMapper } from "./mappers/d1-agent-user-preferences-mapper.js";
import { D1AgentMemoryMapper } from "./mappers/d1-agent-memory-mapper.js";
import { D1AgentPlanMapper } from "./mappers/d1-agent-plan-mapper.js";
import { D1AgentPluginConnectionMapper } from "./mappers/d1-agent-plugin-connection-mapper.js";
import { D1AgentPluginMapper } from "./mappers/d1-agent-plugin-mapper.js";
import { D1AgentRunMapper } from "./mappers/d1-agent-run-mapper.js";
import { D1AgentSkillMapper } from "./mappers/d1-agent-skill-mapper.js";
import { D1AgentToolApprovalMapper } from "./mappers/d1-agent-tool-approval-mapper.js";
import { D1AgentWebSettingsMapper } from "./mappers/d1-agent-web-settings-mapper.js";
import { DurableAgentImageTaskMapper } from "./mappers/durable-agent-image-task-mapper.js";
import { DurableAgentPresentationMapper } from "./mappers/durable-agent-presentation-mapper.js";
import { HttpAgentPluginOAuthProviderMapper } from "./mappers/http-agent-plugin-oauth-provider-mapper.js";
import { HttpCodeSandboxMapper } from "./mappers/http-code-sandbox-mapper.js";
import { HttpDocumentConverterMapper } from "./mappers/http-document-converter-mapper.js";
import { HttpManagedStorageMapper } from "./mappers/http-managed-storage-mapper.js";
import { HttpPresentationMaterialMapper } from "./mappers/http-presentation-material-mapper.js";
import { McpHttpClientMapper } from "./mappers/mcp-http-client-mapper.js";
import { OpenAiAgentAudioMapper } from "./mappers/openai-agent-audio-mapper.js";
import { OpenAiAgentImageMapper } from "./mappers/openai-agent-image-mapper.js";
import { OssAgentAttachmentStorageMapper } from "./mappers/oss-agent-attachment-storage-mapper.js";
import { TavilyWebResearchMapper } from "./mappers/tavily-web-research-mapper.js";
import type { AgentEnvironment } from "./interfaces/agent-environment.js";
import { createAgentRunDispatcher } from "./agent-run-dispatcher.js";

/**
 * Builds the conversation-turn service graph shared by the HTTP entry point and the
 * run-queue consumer. Construction performs no I/O; callers pass an environment that
 * has already been through `resolveRuntimeSettings`.
 */
export function createAgentRunGraph(env: AgentEnvironment) {
  const webSettings = new AgentWebSettingsService(
    new D1AgentWebSettingsMapper(env.DB), env, key => new TavilyWebResearchMapper(key));
  const galleryStore = new GalleryStore(env.DB);
  const contentMedia = new ContentAgentMediaMapper(env);
  const billing = new CoreAgentBillingMapper(env);
  const documentConverter = new HttpDocumentConverterMapper(env.DOCUMENT_CONVERTER_URL, env.DOCUMENT_CONVERTER_TOKEN);
  const codeSandboxMapper = new HttpCodeSandboxMapper(env.CODE_SANDBOX_URL, env.CODE_SANDBOX_TOKEN);
  const presentations = env.PRESENTATION_TASKS && env.PPT_RENDERER_URL && env.PPT_RENDERER_TOKEN
    ? new DurableAgentPresentationMapper(env.PRESENTATION_TASKS) : undefined;
  const attachmentService = new AgentAttachmentService(
    new D1AgentAttachmentMapper(env.DB),
    env.STORAGE_SERVICE_URL ? new HttpManagedStorageMapper(env, new OssAgentAttachmentStorageMapper(env)) : new OssAgentAttachmentStorageMapper(env),
    contentMedia,
    documentConverter,
  );
  const turnRepository = new D1AgentRunMapper(env.DB);
  const mcpService = new AgentMcpService(new D1AgentMcpMapper(env.DB), new McpHttpClientMapper(), env);
  const contentTools = new AgentContentToolsService(new ContentAgentToolsMapper(env));
  const weather = new AgentWeatherService(env);
  const approvalService = new AgentToolApprovalService(
    new D1AgentToolApprovalMapper(env.DB),
    turnRepository,
    new ContentAgentPublicationMapper(env),
    mcpService,
    contentTools,
    weather,
    createAgentRunDispatcher(env),
    { store: galleryStore, platform: new WechatPictureMapper(env) },
  );
  const modelGateway = new CoreModelGatewayMapper(env);
  const pluginInstalls = new D1AgentPluginMapper(env.DB);
  const pluginOAuth = new AgentPluginOAuthService(
    new D1AgentPluginConnectionMapper(env.DB),
    pluginInstalls,
    new HttpAgentPluginOAuthProviderMapper(env),
    new AgentPluginCredentialCipher(env),
    { publicApiBase: env.PLUGIN_OAUTH_PUBLIC_API_BASE ?? null, frontendUrl: env.PLUGIN_OAUTH_FRONTEND_URL ?? null },
  );
  const pluginService = new AgentPluginService(pluginInstalls, pluginOAuth);
  const skillRepository = new D1AgentSkillMapper(env.DB);
  const skillService = new AgentSkillService(skillRepository);
  const memoryService = new AgentMemoryService(new D1AgentMemoryMapper(env.DB));
  const selfLearning = new AgentSelfLearningService(modelGateway, billing, memoryService, skillService);
  const audioService = new AgentAudioService(
    attachmentService,
    new OpenAiAgentAudioMapper(),
    env.DOCUMENT_CONVERTER_URL && env.DOCUMENT_CONVERTER_TOKEN ? documentConverter : undefined,
    { speechAsr: resolveTencentAsrPort(env) },
  );
  const codeSandboxService = new AgentCodeSandboxService(attachmentService, codeSandboxMapper, contentMedia,
    env.SANDBOX_TRANSFER_ENABLED === "true" && env.STORAGE_SERVICE_ENABLED === "true" && !!env.STORAGE_SERVICE_URL);
  const runService = new AgentRunService(
    turnRepository,
    modelGateway,
    billing,
    approvalService,
    skillRepository,
    memoryService,
    attachmentService,
    new AgentRecitationService(new CoreAgentRecitationMapper(env)),
    new ContentAgentBlogAgentMapper(env),
    new AgentPlanService(new D1AgentPlanMapper(env.DB)),
    mcpService,
    new AgentImageService(new CoreAgentImageModelMapper(env), new OpenAiAgentImageMapper(), contentMedia, billing, env.AGENT_IMAGE_BATCH_MAX_COUNT),
    contentTools,
    env.IMAGE_TASKS ? new DurableAgentImageTaskMapper(env.IMAGE_TASKS) : undefined,
    new DocumentArtifactService(attachmentService, undefined, documentConverter),
    new AgentWebResearchService(undefined, async () => webSettings.runtimeProvider()),
    presentations,
    env.PPT_RENDERER_URL && env.PPT_RENDERER_TOKEN ? new PresentationMaterialService(new HttpPresentationMaterialMapper(env.PPT_RENDERER_URL, env.PPT_RENDERER_TOKEN), contentMedia) : undefined,
    selfLearning,
    audioService,
    codeSandboxService,
    pluginService,
    pluginOAuth, galleryStore, executionPolicy(env), new AgentProjectService(new D1ProjectMapper(env.DB)),
    new D1AgentUserPreferencesMapper(env.DB), scultaBinding(env), storybookRenderer(env),
  );
  approvalService.setContinuationRunner((input) => runService.continueAfterApproval(input));
  return {
    galleryStore, contentMedia, webSettings, presentations, documentConverter, codeSandboxMapper, attachmentService,
    audioService, modelGateway, mcpService, approvalService, runService, pluginService, pluginOAuth, skillService, memoryService,
  };
}

/** The sweep moves existing outbox entries only. Never execute a turn with bootstrap-only settings. */
export async function sweepAgentOutboxes(env: AgentEnvironment): Promise<void> {
  const { CORE_SERVICE, CORE_SERVICE_URL, CORE_SERVICE_TOKEN, CLUSTER_INTERNAL_SECRET } = env;
  const core = await resolveBootstrapEnvironment({
    CORE_SERVICE, CORE_SERVICE_URL, CORE_SERVICE_TOKEN, CLUSTER_INTERNAL_SECRET,
  }, "agent");
  const repository = new D1AgentRunMapper(env.DB);
  await Promise.all([
    redispatchPending(repository, createAgentRunDispatcher(env)),
    new AgentModelMeter(repository, new CoreAgentBillingMapper(core)).flush(),
  ]);
}
