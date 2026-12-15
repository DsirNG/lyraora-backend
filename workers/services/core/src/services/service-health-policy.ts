/** Health endpoints are HTTPS, operator-allowlisted hosts; no credentials, redirects or response bodies. */
export function permittedHealthUrl(value: unknown, allowedHosts: string): string | null {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const allowed = allowedHosts.split(",").map(host => host.trim().toLowerCase()).filter(Boolean);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash
      || !/^[a-z0-9.-]+$/.test(hostname) || !hostname.includes(".") || /^[\d.]+$/.test(hostname)
      || /(^|\.)(localhost|local|internal|test|invalid)$/.test(hostname) || !allowed.includes(hostname)) return null;
    return url.href;
  } catch { return null; }
}

