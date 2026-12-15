import { MAX_TASK_BYTES, requireTask, TaskTransferConflict, type TaskEntries, type TaskOwnership, type TaskTransferStore } from "../interfaces/agent-task-transfer.js";
import { inspectTerminalTask } from "./agent-task-inventory.js";

const encoder = new TextEncoder();
// Preserve receipt strings byte-for-byte. Optional undefined object fields are absent on the wire.
function serialize(entries: TaskEntries): string {
  const rows = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify(rows, function (key, value) {
    const raw = this[key];
    requireTask(!(raw === undefined && Array.isArray(this)) && (raw === null || raw === undefined ||
      typeof raw === "string" || typeof raw === "boolean" || Number.isFinite(raw) || Array.isArray(raw) ||
      (typeof raw === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(raw)))));
    return value;
  });
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const sum = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(sum), b => b.toString(16).padStart(2, "0")).join("");
}

export const MAX_CAPSULE_BYTES = MAX_TASK_BYTES + 12 + 16;

/** Authenticated, run-specific capsule. The logical name and all user content stay encrypted. */
export class AgentTaskCapsule {
  private constructor(private readonly key: CryptoKey, private readonly context: Uint8Array<ArrayBuffer>) {}
  static async create(epoch: string, secret: string): Promise<AgentTaskCapsule> {
    requireTask(/^[A-Za-z0-9_-]{16,64}$/.test(epoch) && /^[A-Za-z0-9+/]{43}=$/.test(secret));
    const bytes = Uint8Array.from(atob(secret), c => c.charCodeAt(0));
    requireTask(bytes.length === 32);
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
    return new AgentTaskCapsule(key, encoder.encode(`dinqor:agent:task:v1:${epoch}`));
  }
  async seal(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    requireTask(bytes.length > 0 && bytes.length <= MAX_TASK_BYTES);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: this.context }, this.key, bytes);
    const output = new Uint8Array(12 + encrypted.byteLength);
    output.set(iv);
    output.set(new Uint8Array(encrypted), 12);
    return output;
  }
  // Destination-side routing only: never send a cleartext name or trust a caller-supplied task ID.
  async destinationName(input: ArrayBuffer, expectedDigest: string): Promise<string> {
    const entries = await this.open(input);
    requireTask(await digest(encoder.encode(serialize(entries))) === expectedDigest);
    return inspectTerminalTask(entries).name;
  }
  async open(input: ArrayBuffer): Promise<TaskEntries> {
    requireTask(input.byteLength > 28 && input.byteLength <= MAX_CAPSULE_BYTES);
    try {
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(input, 0, 12),
        additionalData: this.context }, this.key, new Uint8Array(input, 12));
      const json = new TextDecoder("utf-8", { fatal: true }).decode(decrypted);
      const entries: TaskEntries = new Map(JSON.parse(json));
      // Duplicate keys, malformed tuples and non-canonical content cannot be silently dropped.
      requireTask(serialize(entries) === json);
      return entries;
    } catch { throw new TaskTransferConflict(); }
  }
}

/** No D1 or crypto operation takes place inside the destination storage transaction. */
export class AgentTaskTransferService {
  constructor(private readonly store: TaskTransferStore, private readonly ownership: TaskOwnership,
    private readonly codec: AgentTaskCapsule) {}
  private async verify(entries: TaskEntries) {
    requireTask(await this.ownership.verify(inspectTerminalTask(entries)));
  }
  async snapshot() {
    const entries = await this.store.read();
    await this.verify(entries);
    const bytes = encoder.encode(serialize(entries));
    return { body: await this.codec.seal(bytes), digest: await digest(bytes) };
  }
  async restore(input: ArrayBuffer, verifyOnly = false) {
    const entries = await this.codec.open(input);
    await this.verify(entries);
    const expected = serialize(entries);
    const matches = (current: TaskEntries) => serialize(current) === expected;
    // A verification pass must never fill a hole left by an interrupted transfer.
    const outcome = verifyOnly ? "verified" : await this.store.install(entries, matches);
    const actual = await this.store.read();
    requireTask(matches(actual));
    return { outcome, digest: await digest(encoder.encode(serialize(actual))) };
  }
}
