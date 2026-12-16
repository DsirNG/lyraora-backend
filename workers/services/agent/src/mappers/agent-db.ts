import type { D1Binding } from "@dinqor/worker-runtime";
import { TiDBD1Binding, createTiDBExecutor } from "./tidb-d1-binding.js";

/**
 * Agent business-database selection.
 *
 * AGENT_DB_PROVIDER=d1 (default) keeps the exact current behavior: every
 * mapper receives the D1 binding. AGENT_DB_PROVIDER=tidb routes the same
 * mappers to TiDB Cloud Starter through the D1-shaped adapter in
 * tidb-d1-binding.ts. Runtime settings, health probes and the control plane
 * deliberately stay on D1 in both modes (see TIDB.md), so this resolver is
 * only used where agent business data is read or written.
 *
 * TiDB credentials come from Worker secrets only:
 *   TIDB_HOST, TIDB_USERNAME, TIDB_PASSWORD, TIDB_DATABASE
 * or a single TIDB_DATABASE_URL (mysql://user:password@host/database).
 * They are never read from source, logged, or returned in errors.
 */
export interface AgentDbEnvironment {
  DB: D1Binding;
  AGENT_DB_PROVIDER?: string;
  TIDB_HOST?: string;
  TIDB_USERNAME?: string;
  TIDB_PASSWORD?: string;
  TIDB_DATABASE?: string;
  TIDB_DATABASE_URL?: string;
}

export type AgentDbProvider = "d1" | "tidb";

export function agentDbProvider(env: AgentDbEnvironment): AgentDbProvider {
  const value = (env.AGENT_DB_PROVIDER ?? "d1").trim().toLowerCase();
  if (value === "" || value === "d1") return "d1";
  if (value === "tidb") return "tidb";
  throw new Error(`Unsupported AGENT_DB_PROVIDER: ${value}`);
}

// The serverless driver connection is a stateless HTTP client, so one
// binding per credential set can be reused across requests in an isolate.
// The cache key contains the password; it never leaves this module.
const bindingCache = new Map<string, D1Binding>();

export function resolveAgentDb(env: AgentDbEnvironment): D1Binding {
  if (agentDbProvider(env) === "d1") return env.DB;
  const url = env.TIDB_DATABASE_URL?.trim();
  const host = env.TIDB_HOST?.trim();
  const username = env.TIDB_USERNAME?.trim();
  const password = env.TIDB_PASSWORD;
  const database = env.TIDB_DATABASE?.trim();
  if (!url && !(host && username && password && database)) {
    throw new Error(
      "AGENT_DB_PROVIDER=tidb requires TIDB_DATABASE_URL or TIDB_HOST/TIDB_USERNAME/TIDB_PASSWORD/TIDB_DATABASE Worker secrets",
    );
  }
  const key = url ?? `${host}\n${username}\n${password}\n${database}`;
  let binding = bindingCache.get(key);
  if (!binding) {
    if (bindingCache.size >= 4) bindingCache.clear();
    binding = new TiDBD1Binding(
      createTiDBExecutor(url ? { url } : { host, username, password, database }),
    );
    bindingCache.set(key, binding);
  }
  return binding;
}
