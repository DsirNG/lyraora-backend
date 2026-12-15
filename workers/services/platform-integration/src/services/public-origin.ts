const DEFAULT_PUBLIC_API_ORIGIN = "https://api.xiaodongding.dpdns.org";

function parseOrigin(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocal =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (parsed.protocol !== "https:" && !isLocal) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isInternalWorkerHost(origin: string): boolean {
  try {
    return new URL(origin).hostname.toLowerCase().endsWith(".workers.dev");
  } catch {
    return false;
  }
}

/**
 * Resolves the canonical public API origin returned to external clients
 * (uploaded file URLs, webhooks, CI callbacks).
 * Prevents leaking internal cross-account `*.workers.dev` upstream hostnames
 * when requests are proxied behind the Gateway custom domain.
 */
export function resolvePlatformPublicOrigin(
  env: { PLATFORM_PUBLIC_BASE_URL?: string },
  requestUrlOrOrigin?: string | null,
  overrideUrl?: string | null,
): string {
  const override = parseOrigin(overrideUrl);
  if (override) return override;
  const configured = parseOrigin(env.PLATFORM_PUBLIC_BASE_URL);
  if (configured) return configured;
  const fromRequest = parseOrigin(requestUrlOrOrigin);
  if (fromRequest && !isInternalWorkerHost(fromRequest)) return fromRequest;
  return DEFAULT_PUBLIC_API_ORIGIN;
}
