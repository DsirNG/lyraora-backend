import { backgroundAllowed, cutoverMode } from "./services/agent-cutover-policy.js";
import { cutoverUnavailable, isCutoverHistoryRead } from "./controllers/agent-cutover-response.js";
import { handleRuntimeSettings, resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { handleAdminReportRequest } from "./controllers/admin-report-controller.js";
import { handleAdminConversationRequest } from "./controllers/admin-conversation-controller.js";
import { AdminConversationService } from "./services/admin-conversation-service.js";
import { D1AdminConversationMapper } from "./mappers/d1-admin-conversation-mapper.js";
import { AdminReportService } from "./services/admin-report-service.js";
import { D1AdminReportMapper } from "./mappers/d1-admin-report-mapper.js";
import { OssAgentImageUrlMapper } from "./mappers/oss-agent-image-url-mapper.js";
export { AgentImageTaskObject } from "./controllers/agent-image-task-object.js";
export { AgentPresentationTaskObject } from "./controllers/agent-presentation-task-object.js";
import { handleAgentPresentationRequest } from "./controllers/agent-presentation-controller.js";
import { apiError, verifyServiceRequestToken, createBusinessService, type WorkerExecutionContextLike } from "@dinqor/worker-runtime";
import { handleAgentOssSmokeTestRequest } from "./controllers/agent-oss-smoke-test-controller.js";
import { handleAgentAttachmentSmokeTestRequest } from "./controllers/agent-attachment-smoke-test-controller.js";
import { handleAgentConversationRequest } from "./controllers/agent-conversation-controller.js";
import { handleAgentProjectKnowledgeRequest } from "./controllers/agent-project-knowledge-controller.js";
import { handleAgentConfigRequest } from "./controllers/agent-config-controller.js";
import { D1AgentUserPreferencesMapper } from "./mappers/d1-agent-user-preferences-mapper.js";
import { AgentConfigService } from "./services/agent-config-service.js";
import { handleAgentAttachmentRequest } from "./controllers/agent-attachment-controller.js";
import { handleAgentApprovalRequest } from "./controllers/agent-approval-controller.js";
import { handleAgentRunRequest } from "./controllers/agent-run-controller.js";
import { handleAgentWebSocketRequest } from "./controllers/agent-websocket-controller.js";
import { handleAgentSkillRequest } from "./controllers/agent-skill-controller.js";
import { handleAgentPluginOAuthCallbackRequest, handleAgentPluginRequest } from "./controllers/agent-plugin-controller.js";
import { handleAgentMemoryRequest } from "./controllers/agent-memory-controller.js";
import { handleAgentMcpRequest } from "./controllers/agent-mcp-controller.js";
import { handleAgentWebSettingsRequest } from "./controllers/agent-web-settings-controller.js";
import { handleAgentTtsRequest } from "./controllers/agent-tts-controller.js";
import { handleAgentTtsSettingsRequest } from "./controllers/agent-tts-settings-controller.js";
import { AgentTtsService } from "./services/agent-tts-service.js";
import { AgentTtsSettingsService } from "./services/agent-tts-settings-service.js";
import { D1AgentTtsSettingsMapper } from "./mappers/d1-agent-tts-settings-mapper.js";
import { AzureAgentTtsMapper } from "./mappers/azure-agent-tts-mapper.js";
import { EdgeAgentTtsMapper } from "./mappers/edge-agent-tts-mapper.js";
import { D1AgentTtsQuotaMapper } from "./mappers/d1-agent-tts-quota-mapper.js";
import type { AgentTtsProviderPort } from "./interfaces/agent-tts.js";
import { CoreAuthMapper } from "./mappers/core-auth-mapper.js";
import { D1AgentConversationMapper } from "./mappers/d1-agent-conversation-mapper.js";
import type { AgentEnvironment } from "./interfaces/agent-environment.js";
import { AgentAuthService } from "./services/agent-auth-service.js";
import { AgentConversationService } from "./services/agent-conversation-service.js";
import { D1ProjectKnowledgeMapper } from "./mappers/d1-project-knowledge-mapper.js";
import { ProjectKnowledgeService } from "./services/project-knowledge-service.js";
import { handleAdminDocumentServiceRequest } from "./controllers/admin-document-service-controller.js";
import { handleAdminCodeSandboxRequest } from "./controllers/admin-code-sandbox-controller.js";
import { handleAdminStorageRequest } from "./controllers/admin-storage-controller.js";
import { probeExternalServices } from "./services/external-service-diagnostics.js";
import { createAgentRunGraph, sweepAgentOutboxes } from "./agent-run-graph.js";
import { consumeAgentRuns, type AgentRunQueueBatchLike } from "./agent-run-queue.js";
import { createAgentRunDispatcher } from "./agent-run-dispatcher.js";

/**
 * Voice-reply provider chain: Azure Speech first, then the optional
 * self-hosted Edge-TTS service. Key, region, switch, and quota policy
 * come from the admin console (agent_tts_settings) once saved there,
 * with AZURE_* env vars as the pre-admin fallback. The feature stays
 * off until enabled; the frontend falls back to browser
 * speechSynthesis on any error response.
 */
async function createAgentTtsService(env: AgentEnvironment): Promise<AgentTtsService> {
  const settings = new AgentTtsSettingsService(new D1AgentTtsSettingsMapper(env.DB), env);
  const runtime = await settings.runtime();
  const providers: AgentTtsProviderPort[] = [];
  if (runtime.azureKey) {
    providers.push(new AzureAgentTtsMapper(runtime.azureKey, runtime.azureRegion));
  }
  const edgeUrl = env.EDGE_TTS_SERVICE_URL?.trim();
  const edgeToken = env.EDGE_TTS_SERVICE_TOKEN?.trim();
  if (edgeUrl && edgeToken) {
    try {
      const parsed = new URL(edgeUrl);
      const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
      if (parsed.protocol === "https:" || (isLocal && parsed.protocol === "http:")) {
        providers.push(new EdgeAgentTtsMapper(parsed.toString(), edgeToken));
      }
    } catch {
      // Misconfigured Edge URL simply leaves that provider out of the chain.
    }
  }
  return new AgentTtsService(runtime.config, providers, new D1AgentTtsQuotaMapper(env.DB));
}

const agentService = createBusinessService<AgentEnvironment>("agent", async (request, env, context) => {

  const historyOnly = cutoverMode(env.AGENT_CUTOVER_MODE) !== "live";
  const runtimeResponse = await handleRuntimeSettings(request, env, "agent");
  if (runtimeResponse) return runtimeResponse;
  try { env = await resolveRuntimeSettings(env, "agent"); } catch (error) { console.error("agent runtime settings resolution failed", error instanceof Error ? error.message : "unknown error"); return apiError(503, "Runtime settings are unavailable"); }
  const graph = createAgentRunGraph(env);
  const adminReport = await handleAdminReportRequest(request,
    new AdminReportService(new D1AdminReportMapper(env.DB)));
  if (adminReport) return adminReport;
  const diagnostic = await handleAdminConversationRequest(request,
    new AdminConversationService(new D1AdminConversationMapper(env.DB)));
  if (diagnostic) return diagnostic;
  const auth = new AgentAuthService(env.JWT_SECRET, new CoreAuthMapper(env));
  const resolveUser = () => auth.currentUserId(request);
  const agentConfigService = new AgentConfigService(env, new D1AgentUserPreferencesMapper(env.DB));
  const agentConfigResponse = await handleAgentConfigRequest(request, agentConfigService, resolveUser);
  if (agentConfigResponse) return agentConfigResponse;
  const presentationResponse = await handleAgentPresentationRequest(request, graph.presentations, resolveUser);
  if (presentationResponse) return presentationResponse;
  const webSettingsResponse = await handleAgentWebSettingsRequest(request, graph.webSettings, auth);
  if (webSettingsResponse) return webSettingsResponse;
  const ttsSettingsResponse = await handleAgentTtsSettingsRequest(
    request, new AgentTtsSettingsService(new D1AgentTtsSettingsMapper(env.DB), env), auth);
  if (ttsSettingsResponse) return ttsSettingsResponse;
  const documentAdminResponse = await handleAdminDocumentServiceRequest(request, graph.documentConverter, auth);
  if (documentAdminResponse) return documentAdminResponse;
  const codeSandboxAdminResponse = await handleAdminCodeSandboxRequest(request, graph.codeSandboxMapper, auth);
  if (codeSandboxAdminResponse) return codeSandboxAdminResponse;
  const storageAdminResponse = await handleAdminStorageRequest(request, env, auth);
  if (storageAdminResponse) return storageAdminResponse;
  const approvalResponse = await handleAgentApprovalRequest(request, graph.approvalService, resolveUser, context);
  if (approvalResponse) return approvalResponse;
  const galleryPage = new URL(request.url).pathname.match(/^\/api\/agent\/conversations\/(\d+)\/galleries\/([a-f0-9-]{36})\/(\d+)$/);
  if (galleryPage && request.method === "GET") {
    const owner = await resolveUser();
    if (owner instanceof Response) return owner;
    const conversationId = Number(galleryPage[1]), position = Number(galleryPage[3]);
    const snapshot = await graph.galleryStore.get(owner,conversationId,galleryPage[2]);
    const page = snapshot?.items[position-1];
    if (!page) return new Response(null,{status:404});
    try {
      const original = page.assetId ? await graph.contentMedia.readOwned(owner,page.assetId)
        : page.attachmentId ? await graph.attachmentService.readOwnedBytes(owner,page.attachmentId,request.signal) : null;
      if (!original || !/^image\/(png|jpe?g|webp|gif|avif|bmp)$/i.test(original.contentType)) throw new Error("Unavailable");
      return new Response(original.bytes as BodyInit,{headers:{"content-type":original.contentType,"cache-control":"private, no-store","x-content-type-options":"nosniff"}});
    } catch {
      console.warn("agent.gallery.page_failed",{conversationId,position,galleryId:galleryPage[2]});
      return new Response(null,{status:404});
    }
  }
  const attachmentResponse = await handleAgentAttachmentRequest(request, graph.attachmentService, resolveUser);
  if (attachmentResponse) return attachmentResponse;
  const webSocketResponse = await handleAgentWebSocketRequest(request, graph.runService, resolveUser, context);
  if (webSocketResponse) return webSocketResponse;
  const mcpResponse = await handleAgentMcpRequest(request, graph.mcpService, auth);
  if (mcpResponse) return mcpResponse;
  const runResponse = await handleAgentRunRequest(request, graph.runService, resolveUser, context, createAgentRunDispatcher(env));
  if (runResponse) return runResponse;

  const skillResponse = await handleAgentSkillRequest(request, graph.skillService, resolveUser);
  if (skillResponse) return skillResponse;
  const pluginOAuthCallback = await handleAgentPluginOAuthCallbackRequest(request, graph.pluginService);
  if (pluginOAuthCallback) return pluginOAuthCallback;
  const pluginResponse = await handleAgentPluginRequest(request, graph.pluginService, resolveUser);
  if (pluginResponse) return pluginResponse;
  const memoryResponse = await handleAgentMemoryRequest(request, graph.memoryService, resolveUser);
  if (memoryResponse) return memoryResponse;
  // Only resolve voice settings for the synthesize route itself, so other
  // requests never pay (or count) the settings lookup.
  if (new URL(request.url).pathname === "/api/agent/tts/synthesize") {
    const ttsResponse = await handleAgentTtsRequest(request, await createAgentTtsService(env), resolveUser);
    if (ttsResponse) return ttsResponse;
  }

  const projectKnowledgeService = new ProjectKnowledgeService(new D1ProjectKnowledgeMapper(env.DB), graph.contentMedia);
  const projectKnowledgeResponse = await handleAgentProjectKnowledgeRequest(request, projectKnowledgeService, resolveUser);
  if (projectKnowledgeResponse) return projectKnowledgeResponse;

  const conversationService = new AgentConversationService(new D1AgentConversationMapper(env.DB, historyOnly), graph.attachmentService, env.AGENT_MEDIA_PUBLIC_BASE_URL, new OssAgentImageUrlMapper(env));
  return handleAgentConversationRequest(request, conversationService, resolveUser);
});

export default {
  ...agentService,
  async fetch(request: Request, env: AgentEnvironment, context: WorkerExecutionContextLike): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const mode = cutoverMode(env.AGENT_CUTOVER_MODE);
    if (mode !== "live") {
      if (request.method === "GET" && pathname === "/healthz") return agentService.fetch(request, env, context);
      if (request.method === "GET" && pathname === "/readyz") return cutoverUnavailable();
      if (mode !== "invalid" && isCutoverHistoryRead(request, pathname)) return agentService.fetch(request, env, context);
      if (!await verifyServiceRequestToken(request.headers.get("x-dinqor-service-token"), "agent", env)) {
        return apiError(401, "Service authentication required");
      }
      return cutoverUnavailable();
    }
    if (request.method === "GET" && (pathname === "/internal/admin/external-diagnostics" || /^\/internal\/admin\/external-diagnostics\/(storage|ppt-renderer|document-converter|code-sandbox)$/.test(pathname))) {
      if (!await verifyServiceRequestToken(request.headers.get("x-dinqor-service-token"), "agent", env)) {
        return apiError(401, "Service authentication required");
      }
      try {
        const resolved = await resolveRuntimeSettings(env, "agent");
        const singleMatch = pathname.match(/^\/internal\/admin\/external-diagnostics\/(storage|ppt-renderer|document-converter|code-sandbox)$/);
        if (singleMatch) {
          const target = singleMatch[1] as "storage" | "ppt-renderer" | "document-converter" | "code-sandbox";
          const services = await probeExternalServices(resolved, undefined, target);
          const result = services[target];
          return Response.json(
            { service: target, ...result },
            { status: result?.status === "ready" ? 200 : 503 },
          );
        }
        return Response.json({ services: await probeExternalServices(resolved) });
      } catch {
        return apiError(503, "External service diagnostics unavailable");
      }
    }
    const attachmentSmokeTest = await handleAgentAttachmentSmokeTestRequest(request, env);
    if (attachmentSmokeTest) return attachmentSmokeTest;
    const ossSmokeTest = await handleAgentOssSmokeTestRequest(request, env);
    if (ossSmokeTest) return ossSmokeTest;
    return agentService.fetch(request, env, context);
  },
  async scheduled(_event: unknown, env: AgentEnvironment): Promise<void> {
    if (!backgroundAllowed(env.AGENT_CUTOVER_MODE)) return;
    await sweepAgentOutboxes(env);
  },
  async queue(batch: AgentRunQueueBatchLike, env: AgentEnvironment, context: WorkerExecutionContextLike): Promise<void> {
    if (!backgroundAllowed(env.AGENT_CUTOVER_MODE)) {
      console.warn("agent.cutover.queue-deferred", { count: batch.messages.length });
      for (const message of batch.messages) message.retry({ delaySeconds: 300 });
      return;
    }
    await consumeAgentRuns(batch, env, context);
  },
};
