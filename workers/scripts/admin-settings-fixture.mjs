import { afterEach } from "node:test";
import { testD1 } from "./test-d1.mjs";
import { SETTINGS_FIELDS, BILLING_DEFAULTS, handleRuntimeSettings } from "../packages/runtime/src/settings.ts";

const resources = new Set();
afterEach(() => { for (const db of resources) db.close(); resources.clear(); });

/** Functional fixtures explicitly persist their settings through the admin API.
 * Legacy env-shaped fixture inputs are test data, never a production fallback.
 * A separate settings D1 lets older domain-specific DB doubles keep their scope.
 */
export function workerWithAdminSettings(worker, owner) {
  const cache = new WeakMap();
  return { ...worker, async fetch(request, input, context) {
    let pending = cache.get(input);
    if (!pending) {
      pending = (async () => {
        const settingsDb = testD1(new URL(`../services/${owner}/migrations/`, import.meta.url));
        resources.add(settingsDb);
        const db = input.DB;
        const env = { ...input, RUNTIME_SETTINGS_ENABLED: "true",
          RUNTIME_SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 62).toString("base64"),
          DB: { ...db, prepare(sql) {
            return /admin_(?:runtime_settings|shared_runtime_settings)/.test(sql)
              ? settingsDb.binding.prepare(sql) : db.prepare(sql);
          } },
        };
        const fixture = owner === "core" ? { ...BILLING_DEFAULTS, ...input } : input;
        const values = Object.fromEntries(SETTINGS_FIELDS[owner]
          .filter(spec => typeof fixture[spec.key] === "string")
          .map(spec => [spec.key, fixture[spec.key]]));
        const { settingsSection } = await import("../packages/runtime/src/settings.ts");
        let revision = 0;
        for (const section of new Set(Object.keys(values).map(settingsSection))) {
          const response = await handleRuntimeSettings(new Request(section === "runtime" ? `https://fixture/api/admin/runtime-settings/${owner}` : `https://fixture/api/admin/settings/${owner}/${section}`, {
            method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision, values: Object.fromEntries(Object.entries(values).filter(([key]) => settingsSection(key) === section)), reset: [] }),
          }), env, owner, async () => 1);
          if (response.status !== 200) throw new Error(`Cannot save admin fixture ${section}: ${response.status}`);
          revision++;
        }
        return env;
      })();
      cache.set(input, pending);
    }
    return worker.fetch(request, await pending, context);
  } };
}
