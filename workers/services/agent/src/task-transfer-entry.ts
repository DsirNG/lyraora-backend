// Offline-by-default alternate build. Never change the normal Wrangler main to this file.
// Even a missing/mistyped deployment flag must not open the writer in this build.
import agent from "./index.js";
import type { AgentEnvironment } from "./interfaces/agent-environment.js";
import type { AgentRunQueueBatchLike } from "./agent-run-queue.js";
import type { WorkerExecutionContextLike } from "@dinqor/worker-runtime";
export { AgentImageTaskObject, AgentPresentationTaskObject } from "./controllers/agent-task-transfer-object.js";

function frozen(env: AgentEnvironment): AgentEnvironment {
  return { ...env, AGENT_CUTOVER_MODE: "frozen" };
}
export default {
  fetch(request: Request, env: AgentEnvironment, ctx: WorkerExecutionContextLike) {
    return agent.fetch(request, frozen(env), ctx);
  },
  queue(batch: AgentRunQueueBatchLike, env: AgentEnvironment, ctx: WorkerExecutionContextLike) {
    return agent.queue(batch, frozen(env), ctx);
  },
  scheduled(event: unknown, env: AgentEnvironment) {
    return agent.scheduled(event, frozen(env));
  },
};
