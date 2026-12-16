/**
 * Reserved port for externalizing large agent content out of the SQL store.
 *
 * Today message bodies, tool arguments/results and event payloads live in
 * LONGTEXT columns (attachments already live in OSS). On TiDB Starter the
 * binding constraints are storage (5 GiB row store) and RU, both of which
 * large inline JSON inflates on every scan that touches the row. When a
 * payload crosses LARGE_CONTENT_THRESHOLD_BYTES, the mapper layer can store
 * it through this port and keep only the returned key inline, mirroring how
 * agent_attachment already stores object_key instead of bytes.
 *
 * This is an interface reservation only: no mapper calls it yet, and wiring
 * it up must not change product behavior (same content, same retention).
 * See TIDB.md, "RU budget".
 */
export const LARGE_CONTENT_THRESHOLD_BYTES = 64 * 1024;

export interface AgentLargeContentStore {
  /** Store content for an owner; returns the opaque key kept inline. */
  put(ownerUserId: number, content: string): Promise<string>;
  /** Read content previously stored under key; null when absent. */
  get(ownerUserId: number, key: string): Promise<string | null>;
  /** Delete content; deleting a missing key is a no-op. */
  delete(ownerUserId: number, key: string): Promise<void>;
}
