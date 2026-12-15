import { taskRelayScope } from '../interfaces/agent-task-transfer.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { verifyClusterServiceToken } from '@dinqor/worker-runtime';
import { deliverTaskCapsule, readSourceCapsule } from '../mappers/durable-task-relay.js';
import { AgentTaskCapsule, MAX_CAPSULE_BYTES } from '../services/agent-task-transfer-service.js';

interface RelayEnvironment {
  AGENT_CUTOVER_MODE?: string;
  AGENT_TRANSFER_ROLE?: string;
  AGENT_TRANSFER_EPOCH?: string;
  AGENT_TRANSFER_UNTIL?: string;
  AGENT_TRANSFER_AUTH?: string;
  AGENT_TRANSFER_KEY?: string;
  IMAGE_TASKS: Parameters<typeof readSourceCapsule>[0];
  PRESENTATION_TASKS: Parameters<typeof readSourceCapsule>[0];
}

const base = 'https://agent-transfer.internal/v1/';
const denied = (status: number) => new Response(null, { status, headers: { 'cache-control': 'no-store' } });

/** Only available to an explicit named binding on the separately deployed transfer build. */
export class AgentTransferV1 extends WorkerEntrypoint<RelayEnvironment> {
  async fetch(request: Request): Promise<Response> {
    const env = this.env;
    const until = Number(env.AGENT_TRANSFER_UNTIL);
    const { AGENT_TRANSFER_EPOCH: epoch, AGENT_TRANSFER_AUTH: auth, AGENT_TRANSFER_KEY: key } = env;
    const source = env.AGENT_TRANSFER_ROLE === 'source';
    const kind = request.headers.get('x-task-kind');
    const ref = request.headers.get('x-task-reference');
    const action = request.url === base + 'snapshot' ? 'snapshot' : request.url === base + 'restore' ? 'restore' :
      request.url === base + 'verify' ? 'verify' : request.url === base + 'challenge' ? 'challenge' :
      request.url === base + 'confirm' ? 'confirm' : null;
    if (env.AGENT_CUTOVER_MODE !== 'frozen' || (!source && env.AGENT_TRANSFER_ROLE !== 'destination') ||
        !action || source !== (action === 'snapshot' || action === 'challenge') || request.method !== 'POST' ||
        !Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + 3600_000 ||
        !epoch || !/^[A-Za-z0-9_-]{16,64}$/.test(epoch) || !key || !auth || auth === key ||
        !/^[A-Za-z0-9+/]{43}=$/.test(auth) || !ref || !/^[a-f0-9]{64}$/.test(ref) ||
        (kind !== 'IMAGE_TASKS' && kind !== 'PRESENTATION_TASKS')) return denied(403);
    try {
      // Bind the capability to this run, namespace, action and exact source ID or content digest.
      const scope = taskRelayScope(action, kind, until, ref, epoch);
      if (!await verifyClusterServiceToken(request.headers.get('x-dinqor-service-token'), auth, scope)) return denied(403);
      if (action === 'snapshot' || action === 'challenge') {
        // A service binding can represent a zero-byte POST as an empty stream.
        if (request.body && !(await request.body.getReader().read()).done) return denied(400);
        if (action === 'challenge') {
          // A probe has no task identity and can never be installed as a task.
          const codec = await AgentTaskCapsule.create(epoch, key);
          const proof = await codec.seal(new TextEncoder().encode(JSON.stringify([['probe', ref]])));
          return new Response(proof, { headers: { 'cache-control': 'no-store', 'content-type': 'application/octet-stream' } });
        }
        const { bytes, digest } = await readSourceCapsule(env[kind], ref);
        if (Date.now() >= until) return denied(403);
        return new Response(bytes, { headers: { 'cache-control': 'no-store', 'content-type': 'application/octet-stream',
          'x-agent-task-sha256': digest } });
      }
      const length = Number(request.headers.get('x-task-size'));
      const contentLength = request.headers.get('content-length');
      if (request.headers.get('content-type') !== 'application/octet-stream' || !Number.isSafeInteger(length) ||
          length <= 28 || length > (action === 'confirm' ? 256 : MAX_CAPSULE_BYTES) || !request.body ||
          (contentLength !== null && Number(contentLength) !== length)) return denied(400);
      // The binding may stream without Content-Length. Never buffer more than the declared bound.
      const reader = request.body.getReader();
      const data = new Uint8Array(length);
      let offset = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.byteLength > length || Date.now() >= until) return denied(400);
          data.set(value, offset);
          offset += value.byteLength;
        }
      } finally { await reader.cancel(); }
      if (offset !== length || Date.now() >= until) return denied(400);
      const bytes = data.buffer;
      const codec = await AgentTaskCapsule.create(epoch, key);
      if (action === 'confirm') {
        const proof = await codec.open(bytes);
        if (proof.size !== 1 || proof.get('probe') !== ref || Date.now() >= until) return denied(409);
        return Response.json({ confirmed: true, nonce: ref }, { headers: { 'cache-control': 'no-store' } });
      }
      const result = await deliverTaskCapsule(env[kind], kind, codec, { bytes, digest: ref }, action);
      if (Date.now() >= until) return denied(403);
      return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    } catch { return denied(409); }
  }
}
