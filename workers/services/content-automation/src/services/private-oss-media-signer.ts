import { inferOssRegion, signedOssGetUrl } from "@dinqor/worker-runtime/oss";
import type { ContentEnvironment } from "../interfaces/content-environment.js";

const OSS_AUTH_QUERY_KEYS = new Set([
  "x-oss-additional-headers",
  "x-oss-credential",
  "x-oss-date",
  "x-oss-expires",
  "x-oss-signature-version",
  "x-oss-signature",
  "x-oss-security-token",
  "ossaccesskeyid",
  "expires",
  "signature",
  "security-token",
]);

const HTTPS_URL_IN_CONTENT = /https:\/\/[a-z0-9.-]+\/[^\s)"'<>\]]+/gi;
const DEFAULT_EXPIRES_SECONDS = 86_400;

export interface PrivateOssMediaSigner {
  signUrl(rawUrl: string): Promise<string>;
  signContent(content: string): Promise<string>;
}

/**
 * Re-signs private Aliyun OSS URLs (including previously signed URLs whose 24-hour
 * query-string credentials have expired) across post cover images and Markdown/HTML content.
 */
export function createPrivateOssMediaSigner(
  env: Pick<
    ContentEnvironment,
    | "ALIYUN_OSS_ACCESS_KEY_ID"
    | "ALIYUN_OSS_ACCESS_KEY_SECRET"
    | "ALIYUN_OSS_ENDPOINT"
    | "ALIYUN_OSS_BUCKET"
    | "ALIYUN_OSS_LEGACY_BUCKET"
    | "ALIYUN_OSS_REGION"
  >,
  now: () => Date = () => new Date(),
): PrivateOssMediaSigner {
  const accessKeyId = env.ALIYUN_OSS_ACCESS_KEY_ID?.trim();
  const accessKeySecret = env.ALIYUN_OSS_ACCESS_KEY_SECRET?.trim();
  const rawEndpoint = env.ALIYUN_OSS_ENDPOINT?.trim();
  const endpointHost = rawEndpoint
    ? rawEndpoint.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase()
    : "";
  const buckets = [env.ALIYUN_OSS_BUCKET?.trim(), env.ALIYUN_OSS_LEGACY_BUCKET?.trim()]
    .filter((value): value is string => Boolean(value));
  const allowedHosts = endpointHost
    ? new Set(buckets.map((bucket) => `${bucket.toLowerCase()}.${endpointHost}`))
    : new Set<string>();
  const region = env.ALIYUN_OSS_REGION?.trim() || (rawEndpoint ? inferOssRegion(rawEndpoint) : undefined);

  const signUrl = async (rawUrl: string): Promise<string> => {
    if (!accessKeyId || !accessKeySecret || !region || allowedHosts.size === 0) return rawUrl;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return rawUrl;
    }
    if (parsed.protocol !== "https:" || !allowedHosts.has(parsed.hostname.toLowerCase())) return rawUrl;

    const clean = new URL(parsed.toString());
    const keysToRemove: string[] = [];
    clean.searchParams.forEach((_value, key) => {
      if (OSS_AUTH_QUERY_KEYS.has(key.toLowerCase())) keysToRemove.push(key);
    });
    for (const key of keysToRemove) clean.searchParams.delete(key);

    return (await signedOssGetUrl(
      clean,
      { accessKeyId, accessKeySecret, region },
      DEFAULT_EXPIRES_SECONDS,
      now(),
    )).toString();
  };

  const signContent = async (content: string): Promise<string> => {
    if (!content || !accessKeyId || !accessKeySecret || !region || allowedHosts.size === 0) {
      return content;
    }
    if (!content.includes("https://")) return content;
    const matches = content.match(HTTPS_URL_IN_CONTENT);
    if (!matches || matches.length === 0) return content;

    const uniqueMatches = [...new Set(matches)];
    const replacements = new Map<string, string>();
    await Promise.all(uniqueMatches.map(async (matched) => {
      const htmlAmpEscaped = matched.includes("&amp;");
      const unescaped = htmlAmpEscaped ? matched.replace(/&amp;/g, "&") : matched;
      const signed = await signUrl(unescaped);
      if (signed !== unescaped) {
        replacements.set(matched, htmlAmpEscaped ? signed.replace(/&/g, "&amp;") : signed);
      }
    }));
    if (replacements.size === 0) return content;

    return content.replace(HTTPS_URL_IN_CONTENT, (matched) => replacements.get(matched) ?? matched);
  };

  return { signUrl, signContent };
}
