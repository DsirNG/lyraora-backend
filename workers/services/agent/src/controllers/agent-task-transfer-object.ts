import type { D1Binding } from "@dinqor/worker-runtime";
import { TaskTransferConflict } from "../interfaces/agent-task-transfer.js";
import { D1TaskOwnershipMapper, DurableTaskTransferMapper, type TaskStorage } from "../mappers/agent-task-transfer-mapper.js";
import { resolveAgentDb } from "../mappers/agent-db.js";
import { AgentTaskCapsule, AgentTaskTransferService, MAX_CAPSULE_BYTES } from "../services/agent-task-transfer-service.js";
import { deferFrozenAlarm } from "../services/agent-cutover-policy.js";

interface TransferState {
  id: { toString(): string };
  storage: TaskStorage & { setAlarm(time: number): Promise<void> };
}
interface TransferEnvironment {
  DB: D1Binding;
  AGENT_DB_PROVIDER?: string;
  TIDB_HOST?: string;
  TIDB_USERNAME?: string;
  TIDB_PASSWORD?: string;
  TIDB_DATABASE?: string;
  TIDB_DATABASE_URL?: string;
  AGENT_CUTOVER_MODE?: string;
  AGENT_TRANSFER_ROLE?: string;
  AGENT_TRANSFER_EPOCH?: string;
  AGENT_TRANSFER_KEY?: string;
  AGENT_TRANSFER_UNTIL?: string;
}
type Namespace = { idFromName(name: string): { toString(): string } };
const deny = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });

/** Private DO binding only. Never mounted by the public Agent or Gateway entrypoint. */
export class AgentTaskTransferObject {
  constructor(private readonly state: TransferState, private readonly env: TransferEnvironment,
    private readonly namespace: Namespace, private readonly kind: "image" | "presentation") {}
  async fetch(request: Request): Promise<Response> {
    const env = this.env;
    const until = Number(env.AGENT_TRANSFER_UNTIL);
    const source = env.AGENT_TRANSFER_ROLE === "source";
    const verifyOnly = !source && request.url === "https://task-transfer.internal/v1/verify";
    if (env.AGENT_CUTOVER_MODE !== "frozen" || (!source && env.AGENT_TRANSFER_ROLE !== "destination") ||
        !Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + 3600_000 ||
        !env.AGENT_TRANSFER_EPOCH || !env.AGENT_TRANSFER_KEY || request.method !== "POST" ||
        (!verifyOnly && request.url !== `https://task-transfer.internal/v1/${source ? "snapshot" : "restore"}`)) return deny(403);
    try {
      const codec = await AgentTaskCapsule.create(env.AGENT_TRANSFER_EPOCH, env.AGENT_TRANSFER_KEY);
      const ownership = new D1TaskOwnershipMapper(resolveAgentDb(env), name =>
        name.startsWith(this.kind === "image" ? "image-" : "presentation:") &&
        this.namespace.idFromName(name).toString() === this.state.id.toString());
      const transfer = new AgentTaskTransferService(new DurableTaskTransferMapper(this.state.storage, until), ownership, codec);
      if (source) {
        const {body, digest} = await transfer.snapshot();
        return new Response(body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store",
          "x-agent-task-sha256": digest } });
      }
      const length = Number(request.headers.get("content-length"));
      if (request.headers.get("content-type") !== "application/octet-stream" || !Number.isSafeInteger(length) ||
          length <= 28 || length > MAX_CAPSULE_BYTES) return deny(400);
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength !== length || Date.now() >= until) return deny(400);
      return Response.json(await transfer.restore(bytes, verifyOnly), { headers: { "cache-control": "no-store" } });
    } catch (error) {
      return deny(error instanceof TaskTransferConflict ? 409 : 503);
    }
  }
  async alarm(): Promise<void> { return deferFrozenAlarm(this.state.storage); }
}

// These two exports are used only by the separately reviewed transfer entrypoint.
export class AgentImageTaskObject extends AgentTaskTransferObject {
  constructor(state: TransferState, env: TransferEnvironment & { IMAGE_TASKS: Namespace }) {
    super(state, env, env.IMAGE_TASKS, "image");
  }
}
export class AgentPresentationTaskObject extends AgentTaskTransferObject {
  constructor(state: TransferState, env: TransferEnvironment & { PRESENTATION_TASKS: Namespace }) {
    super(state, env, env.PRESENTATION_TASKS, "presentation");
  }
}
