import { backgroundAllowed, deferFrozenAlarm } from "../services/agent-cutover-policy.js";
import { cutoverUnavailable } from "./agent-cutover-response.js";
import { resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import type { PresentationStorage } from "../interfaces/agent-presentation.js";
import { D1AgentAttachmentMapper } from "../mappers/d1-agent-attachment-mapper.js";
import { OssAgentAttachmentStorageMapper } from "../mappers/oss-agent-attachment-storage-mapper.js";
import { HttpManagedStorageMapper } from "../mappers/http-managed-storage-mapper.js";
import { HttpPresentationRendererMapper } from "../mappers/http-presentation-renderer-mapper.js";
import { AgentAttachmentService } from "../services/agent-attachment-service.js";
import { AgentPresentationTaskService } from "../services/agent-presentation-task-service.js";
import { PresentationError } from "../services/agent-presentation-validation.js";
import { ContentAgentMediaMapper } from "../mappers/content-agent-media-mapper.js";
import { PresentationAssetMapper } from "../mappers/presentation-asset-mapper.js";

export class AgentPresentationTaskObject {
  constructor(private readonly state: { storage: PresentationStorage; blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> }, private readonly env: AgentEnvironment) {}
  private async currentTasks() {
    const env = await resolveRuntimeSettings(this.env, "agent"), state = this.state;
    const media = new ContentAgentMediaMapper(env);
    const legacy = new OssAgentAttachmentStorageMapper(env);
    const storage = env.STORAGE_SERVICE_URL ? new HttpManagedStorageMapper(env, legacy, undefined, "agent.presentation") : legacy;
    const attachments = new AgentAttachmentService(new D1AgentAttachmentMapper(env.DB), storage, media);
    const renderer = new HttpPresentationRendererMapper(env.PPT_RENDERER_URL ?? "", env.PPT_RENDERER_TOKEN ?? "");
    return new AgentPresentationTaskService(state.storage, renderer,
      new AgentAttachmentService(new D1AgentAttachmentMapper(env.DB), storage),
      callback => state.blockConcurrencyWhile(callback), new PresentationAssetMapper(attachments, media, undefined, asset => renderer.compact(asset)));
  }
  async fetch(request: Request): Promise<Response> {
    if (!backgroundAllowed(this.env.AGENT_CUTOVER_MODE)) return cutoverUnavailable();
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    try {
      const tasks = await this.currentTasks();
      const input = await request.json() as Record<string, unknown>;
      const userId = input.userId;
      if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) return apiError(401, "身份无效");
      const action = new URL(request.url).pathname.slice(1);
      if (action === "review-pages") {
        if (typeof input.conversationId !== "number" || !Number.isSafeInteger(input.conversationId)
            || typeof input.version !== "number" || !Number.isSafeInteger(input.version) || input.version < 1)
          return apiError(400, "PPT 审稿参数无效");
        const previews = await tasks.reviewPages(userId, input.conversationId, input.version);
        return jsonResponse({ code: 200, message: "success", data: { previews } });
      }
      if (action === "render-previews") {
        const version = input.version !== undefined ? Number(input.version) : undefined;
        return jsonResponse({ code: 200, message: "success", data: { previews: await tasks.renderPreviews(userId, version) } });
      }
      if (action === "start") {
        if (typeof input.id !== "string" || !/^[a-f0-9]{32}$/.test(input.id)
          || typeof input.conversationId !== "number" || !Number.isSafeInteger(input.conversationId) || input.conversationId <= 0) return apiError(400, "PPT 参数无效");
        await tasks.start({ id: input.id, userId, conversationId: input.conversationId, deck: input.deck });
      } else if (action !== "get") await tasks.mutate(userId, action, input);
      const version = action === "get" && input.version !== undefined ? Number(input.version) : undefined;
      return jsonResponse({ code: 200, message: "success", data: await tasks.view(userId, version) });
    } catch (error) {
      if (error instanceof PresentationError) return apiError(error.status, error.message);
      if (error instanceof SyntaxError) return apiError(400, "PPT 请求格式无效");
      return apiError(503, "PPT 服务暂不可用");
    }
  }
  async alarm(): Promise<void> {
    if (!backgroundAllowed(this.env.AGENT_CUTOVER_MODE)) return deferFrozenAlarm(this.state.storage);
    return (await this.currentTasks()).alarm();
  }
}
