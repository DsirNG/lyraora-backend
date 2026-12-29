import type { AgentModelEndpoint } from "../interfaces/agent-model-gateway.js";

// A refusal applies to one account, model and protocol. Never retain a key,
// response body or request URL. Isolate-local entries are advisory and short-lived.
const cooldowns = new Map<string, number>();
const cooldownMs = 120_000;
export class ClientRefusals {
  private readonly refused = new Set<string>();

  constructor(private readonly userId: number, private readonly now = Date.now) {}

  private key(route: AgentModelEndpoint) {
    return JSON.stringify([this.userId, route.providerId, route.model, route.apiStyle]);
  }

  reject(route: AgentModelEndpoint) {
    const key = this.key(route);
    this.refused.add(key);
    if (cooldowns.size >= 256) cooldowns.delete(cooldowns.keys().next().value!);
    cooldowns.set(key, this.now() + cooldownMs);
  }

  private blocked(route: AgentModelEndpoint) {
    const key = this.key(route);
    if (this.refused.has(key)) return true;
    const until = cooldowns.get(key);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    cooldowns.delete(key);
    return false;
  }

  skip(route: AgentModelEndpoint, routes: AgentModelEndpoint[]) {
    return routes.length > 1 && this.blocked(route) && routes.some(other => !this.blocked(other));
  }

  accepted(route: AgentModelEndpoint) {
    const key = this.key(route);
    this.refused.delete(key);
    cooldowns.delete(key);
  }
}

// Never forward arbitrary upstream error text, request IDs, URLs or headers into logs.
export async function providerDenial(response: Response): Promise<string> {
  if (response.headers.get("cf-mitigated") === "challenge") return "edge_challenge";
  const reader = response.body?.getReader();
  if (!reader) return "unknown";
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bound diagnostics so a slow error body cannot stall the next provider.
    const deadline = new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 100); });
    const bytes = new Uint8Array(4096);
    let used = 0;
    // An error code or multibyte character may span several stream chunks.
    for (let reads = 0; reads < 64 && used < bytes.length; reads++) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (!chunk || chunk.done) break;
      const part = chunk.value.subarray(0, bytes.length - used);
      bytes.set(part, used);
      used += part.length;
    }
    if (!used) return "unknown";
    const text = new TextDecoder().decode(bytes.subarray(0, used));
    if (/\bclient_not_allowed\b|仅支持最新官方交互式编程客户端/i.test(text)) return "client_not_allowed";
    if (/error\s*1020|cf-error-details|challenge-platform|web application firewall/i.test(text)) return "edge_block";
    if (/unsupported_country|country.*not supported|region.*restricted|地区限制/i.test(text)) return "region";
    if (/ip.{0,40}(?:denied|forbidden|blocked|allowlist|whitelist|not allowed|白名单|不允许)|来源限制/i.test(text)) return "source_ip";
    if (/invalid_api_key|invalid api key|token.{0,20}(?:expired|disabled)|无效的令牌/i.test(text)) return "credential";
    if (/model.{0,50}(?:access|permission|allowed|forbidden)|access to (?:the |this )?model|无权访问.*模型|模型权限/i.test(text)) return "model_access";
    if (/insufficient_quota|insufficient balance|余额不足|额度不足/i.test(text)) return "quota";
    if (/user.agent|client.{0,20}(?:not allowed|unsupported)|only.{0,24}codex/i.test(text)) return "client_restriction";
    return response.headers.get("content-type")?.includes("text/html") ? "other_html" : "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timeout);
    void reader.cancel().catch(() => {});
  }
}
