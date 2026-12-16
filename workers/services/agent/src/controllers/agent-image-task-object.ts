import { backgroundAllowed, deferFrozenAlarm } from "../services/agent-cutover-policy.js";
import { cutoverUnavailable } from "./agent-cutover-response.js";
import { tracedImageFetch } from "../mappers/image-http-trace.js";
import { resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import type { AgentImageTask, AgentImageTaskStorage } from "../interfaces/agent-image-task.js";
import { D1AgentRunMapper } from "../mappers/d1-agent-run-mapper.js";
import { resolveAgentDb } from "../mappers/agent-db.js";
import { CoreAgentImageModelMapper } from "../mappers/core-agent-image-model-mapper.js";
import { OpenAiAgentImageMapper } from "../mappers/openai-agent-image-mapper.js";
import { ContentAgentMediaMapper } from "../mappers/content-agent-media-mapper.js";
import { CoreAgentBillingMapper } from "../mappers/core-agent-billing-mapper.js";
import { AgentImageService } from "../services/agent-image-service.js";
import { AgentImageTaskService } from "../services/agent-image-task-service.js";

export class AgentImageTaskObject {
  constructor(private readonly state: {
    storage: AgentImageTaskStorage;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  }, private readonly env: AgentEnvironment) {}
  private async currentService(task?: AgentImageTask) {
    const env = await resolveRuntimeSettings(this.env, "agent");
    const media = new ContentAgentMediaMapper(env);
    const sourceId = task?.imageAssetId ?? (task?.args as {asset_id?:number})?.asset_id;
    const source = task?.tool === "image_edit" && sourceId ? await media.findOwned(task.userId,sourceId).catch(() => null) : null;
    return new AgentImageTaskService(this.state.storage, D1AgentRunMapper.forImageTask(resolveAgentDb(env)),
      new AgentImageService(new CoreAgentImageModelMapper(env), new OpenAiAgentImageMapper(task ? tracedImageFetch(resolveAgentDb(env),task,source?.publicUrl) : undefined),
        media, new CoreAgentBillingMapper(env), env.AGENT_IMAGE_BATCH_MAX_COUNT));
  }
  async fetch(request: Request): Promise<Response> {
    if (!backgroundAllowed(this.env.AGENT_CUTOVER_MODE)) return cutoverUnavailable();
    if (request.method !== "POST" || new URL(request.url).pathname !== "/start") return new Response(null, { status: 404 });
    const task = await request.json() as AgentImageTask;
    if (![task.userId, task.conversationId, task.runVersion].every((n) => Number.isSafeInteger(n) && n > 0)) {
      return new Response(null, { status: 400 });
    }
    const service = await this.currentService();
    await this.state.blockConcurrencyWhile(() => service.start(task));
    return new Response(null, { status: 202 });
  }

  async alarm(): Promise<void> {
    if (!backgroundAllowed(this.env.AGENT_CUTOVER_MODE)) return deferFrozenAlarm(this.state.storage);
    return (await this.currentService(await this.state.storage.get<AgentImageTask>("task"))).alarm();
  }
}
