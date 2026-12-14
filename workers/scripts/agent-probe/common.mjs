// This directory is preview-only. Never use production signing or service keys here.
export function live(env) {
  const remaining = Number(env.PROBE_UNTIL) - Date.now();
  return remaining > 0 && remaining <= 15 * 60_000 && !env.MASTER_ENCRYPTION_KEY &&
    !env.CLUSTER_INTERNAL_SECRET && !env.CORE_SERVICE && !env.AGENT_SERVICE && !env.AGENT_RUNS &&
    typeof env.JWT_SECRET === 'string' && env.JWT_SECRET.length >= 32;
}
export function result(status, data = {}) {
  return Response.json(data, {status, headers:{'cache-control':'no-store'}});
}
export const listPath = '/api/agent/conversations';
