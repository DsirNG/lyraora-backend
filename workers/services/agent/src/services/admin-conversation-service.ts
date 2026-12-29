import type { AdminConversationRepository, AdminConversationListQuery, DiagnosticQuery } from "../interfaces/admin-conversation-repository.js";

const secretKey = /(?:authorization|cookie|password|passwd|secret|apiKey|accessToken|refreshToken|idToken|shareToken|signature|credentials?|token)$/i;
const signedQuery = /([?&](?:[^\s?&#=]*(?:token|signature|credential|secret|api[_-]?key)|OSSAccessKeyId|X-Amz-[^=\s&]+|X-Oss-[^=\s&]+)=)[^\s&#"'<>]*/gi;

function redactText(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|authorization|cookie)["']?\s*[=:]\s*["']?)[^\s,;"'<>]+/gi, "$1[REDACTED]")
    .replace(signedQuery, "$1[REDACTED]");
}

/** Redacts structured credentials even when a tool payload is nested inside a JSON string. */
export function redactDiagnostic(value: unknown, depth = 0): unknown {
  if (depth > 24) return "[REDACTED: nesting limit]";
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object") return JSON.stringify(redactDiagnostic(parsed, depth + 1));
    } catch { /* Ordinary message text. */ }
    return redactText(value);
  }
  if (Array.isArray(value)) return value.map(item => redactDiagnostic(item, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, secretKey.test(key.replace(/[-_]/g, "")) ? "[REDACTED]" : redactDiagnostic(item, depth + 1)]));
  return value;
}

export class AdminConversationService {
  constructor(private readonly repository: AdminConversationRepository) {}
  async list(query: AdminConversationListQuery) {
    return redactDiagnostic(await this.repository.list(query));
  }
  async inspect(id: number, query: DiagnosticQuery) {
    const result = await this.repository.inspect(id, query);
    return result ? redactDiagnostic(result) : null;
  }
}
