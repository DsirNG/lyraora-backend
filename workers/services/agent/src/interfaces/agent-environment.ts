import type { D1Binding, ServiceEnvironment } from "@dinqor/worker-runtime";
import type { AgentImageTaskNamespace } from "./agent-image-task.js";
import type { PresentationNamespace } from "./agent-presentation.js";
import type { AgentModelEnvironment } from "./agent-model-gateway.js";
import type { AgentImageModelEnvironment } from "./agent-image-model-environment.js";
import type { AgentWebResearchEnvironment } from "./agent-web-research-port.js";
import type { ContentAgentPublicationEnvironment } from "../mappers/content-agent-publication-mapper.js";

/** Cloudflare Queue producer binding: the turn is executed outside the request that started it. */
export interface AgentRunQueueProducer {
  send(message: unknown, options?: { contentType?: "json" | "text" | "bytes" | "v8" }): Promise<void>;
}

export interface AgentEnvironment extends ServiceEnvironment, AgentModelEnvironment, AgentImageModelEnvironment, AgentWebResearchEnvironment, ContentAgentPublicationEnvironment {
  STORYBOOK_SERVICE_URL?: string;
  STORYBOOK_SERVICE_TOKEN?: string;
  SCULTA_SERVICE_URL?: string;
  SCULTA_SERVICE_TOKEN?: string;
  SCULTA_SERVICE?: import("@dinqor/worker-runtime").WorkerServiceBinding;
  DB: D1Binding;
  PLATFORM_INTEGRATION_SERVICE_URL?: string;
  PLATFORM_INTEGRATION_SERVICE_TOKEN?: string;
  IMAGE_TASKS?: AgentImageTaskNamespace;
  PRESENTATION_TASKS?: PresentationNamespace;
  /** Present only when the queue transport is configured; absence keeps turns inline in the request. */
  AGENT_RUNS?: AgentRunQueueProducer;
  AGENT_RUN_TRANSPORT?: string;
  /** Deployment-only. Missing means live; unexpected values stop all admissions. */
  AGENT_CUTOVER_MODE?: string;
  PPT_RENDERER_URL?: string;
  PPT_RENDERER_TOKEN?: string;
  DOCUMENT_CONVERTER_URL?: string;
  DOCUMENT_CONVERTER_TOKEN?: string;
  AGENT_EXEC_AUTO_CONTINUE?: string;
  AGENT_EXEC_MAX_SEGMENTS?: string;
  AGENT_EXEC_FAILURE_LIMIT?: string;
  AGENT_EXEC_REVIEW_LIMIT?: string;
  AGENT_EXEC_AUTO_DISCOVERY?: string;
  AGENT_EXEC_VISUAL_REVIEW?: string;
  SANDBOX_TRANSFER_ENABLED?: string;
  CODE_SANDBOX_URL?: string;
  CODE_SANDBOX_TOKEN?: string;
  STORAGE_SERVICE_URL?: string;
  STORAGE_SERVICE_TOKEN?: string;
  STORAGE_ADMIN_TOKEN?: string;
  STORAGE_SERVICE_ENABLED?: string;
  JWT_SECRET?: string;
  AGENT_MEDIA_PUBLIC_BASE_URL?: string;
  AGENT_GENERATED_MEDIA_OSS_PREFIX?: string;
  AGENT_IMAGE_BATCH_MAX_COUNT?: string;
  ALIYUN_OSS_ENDPOINT?: string;
  ALIYUN_OSS_BUCKET?: string;
  ALIYUN_OSS_LEGACY_BUCKET?: string;
  ALIYUN_OSS_REGION?: string;
  ALIYUN_OSS_ACCESS_KEY_ID?: string;
  ALIYUN_OSS_ACCESS_KEY_SECRET?: string;
  AGENT_OSS_OBJECT_PREFIX?: string;
  AGENT_OSS_SMOKE_TEST_ENABLED?: string;
  AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY?: string;
  AGENT_WEB_CREDENTIAL_ENCRYPTION_KEY?: string;
  AGENT_MCP_CLIENT_ENABLED?: string;
  AGENT_PLUGIN_CREDENTIAL_ENCRYPTION_KEY?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  NOTION_OAUTH_CLIENT_ID?: string;
  NOTION_OAUTH_CLIENT_SECRET?: string;
  PLUGIN_OAUTH_PUBLIC_API_BASE?: string;
  PLUGIN_OAUTH_FRONTEND_URL?: string;
  AGENT_CHAT_ENABLED?: string;
  AGENT_MINIAPP_CHAT_ENABLED?: string;
  WEATHER_USER_AGENT?: string;
  WEATHER_GEOCODING_URL?: string;
  WEATHER_FORECAST_URL?: string;
  TENCENT_ASR_ENABLED?: string;
  TENCENT_ASR_SECRET_ID?: string;
  TENCENT_ASR_SECRET_KEY?: string;
  TENCENT_ASR_REGION?: string;
  TENCENT_ASR_ENDPOINT?: string;
  TENCENT_ASR_ENGINE?: string;
  CONTENT_AUTOMATION_SERVICE?: { fetch(request: Request): Promise<Response> };
}
