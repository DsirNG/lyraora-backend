import { requireTask } from '../interfaces/agent-task-transfer.js';
import { AgentTaskCapsule, MAX_CAPSULE_BYTES } from '../services/agent-task-transfer-service.js';

interface ObjectId { toString(): string }
interface PrivateNamespace {
  idFromName(name: string): ObjectId;
  idFromString(id: string): ObjectId;
  get(id: ObjectId): { fetch(request: Request): Promise<Response> };
}
const endpoint = 'https://task-transfer.internal/v1/';
const hashPattern = /^[a-f0-9]{64}$/;

/** Only for the isolated transfer build. No Worker ingress, user-supplied URL or production transport. */
export async function readSourceCapsule(namespace: PrivateNamespace, sourceId: string) {
  requireTask(hashPattern.test(sourceId));
  const id = namespace.idFromString(sourceId);
  requireTask(id.toString() === sourceId);
  const response = await namespace.get(id).fetch(new Request(endpoint + 'snapshot', {
    method: 'POST', signal: AbortSignal.timeout(30_000), redirect: 'manual',
  }));
  const digest = response.headers.get('x-agent-task-sha256');
  requireTask(response.status === 200 && response.headers.get('content-type') === 'application/octet-stream' &&
    digest && hashPattern.test(digest));
  const bytes = await response.arrayBuffer();
  requireTask(bytes.byteLength > 28 && bytes.byteLength <= MAX_CAPSULE_BYTES);
  return { bytes, digest };
}

/** Resolve the logical name only on the destination; it is never returned to the coordinator. */
export async function deliverTaskCapsule(namespace: PrivateNamespace, kind: 'IMAGE_TASKS' | 'PRESENTATION_TASKS',
  codec: AgentTaskCapsule, input: { bytes: ArrayBuffer; digest: string }, action: 'restore' | 'verify') {
  requireTask((action === 'restore' || action === 'verify') && hashPattern.test(input.digest));
  const name = await codec.destinationName(input.bytes, input.digest);
  requireTask(kind === 'IMAGE_TASKS' && name.startsWith('image-') ||
    kind === 'PRESENTATION_TASKS' && name.startsWith('presentation:'));
  const id = namespace.idFromName(name);
  const response = await namespace.get(id).fetch(new Request(endpoint + action, {
    method: 'POST', body: input.bytes, signal: AbortSignal.timeout(30_000), redirect: 'manual',
    headers: { 'content-type': 'application/octet-stream' },
  }));
  requireTask(response.status === 200);
  const receipt = await response.json() as { digest?: unknown; outcome?: unknown };
  requireTask(receipt?.digest === input.digest && (action === 'verify' ? receipt.outcome === 'verified' :
    receipt.outcome === 'installed' || receipt.outcome === 'unchanged'));
  return { targetId: id.toString(), digest: input.digest, outcome: receipt.outcome };
}
