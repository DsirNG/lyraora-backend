import {
  AgentOAuthProviderError,
  type AgentOAuthTokenSet,
  type AgentPluginOAuthProviderPort,
} from "../interfaces/agent-plugin-oauth-provider.js";
import type { AgentPluginProvider } from "../interfaces/agent-plugin-connection-repository.js";

export interface AgentPluginOAuthEnvironment {
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  NOTION_OAUTH_CLIENT_ID?: string;
  NOTION_OAUTH_CLIENT_SECRET?: string;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_CHARS = 64 * 1024;
const USER_AGENT = "DinQorAI-Plugin-OAuth";
/** Notion reports no `expires_in`; its access tokens are short lived, so refresh well before an hour. */
const NOTION_TOKEN_TTL_SECONDS = 55 * 60;
const NOTION_VERSION = "2022-06-28";

/** Reads a bounded JSON object; provider error bodies are never surfaced to callers. */
async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** HTTP adapter for GitHub (OAuth App), Google OAuth 2.0 and Notion (confidential client) code flows. */
export class HttpAgentPluginOAuthProviderMapper implements AgentPluginOAuthProviderPort {
  constructor(private readonly env: AgentPluginOAuthEnvironment) {}

  private credentials(provider: AgentPluginProvider): { clientId: string; clientSecret: string } | null {
    const clientId = provider === "github" ? this.env.GITHUB_OAUTH_CLIENT_ID
      : provider === "google" ? this.env.GOOGLE_OAUTH_CLIENT_ID
        : this.env.NOTION_OAUTH_CLIENT_ID;
    const clientSecret = provider === "github" ? this.env.GITHUB_OAUTH_CLIENT_SECRET
      : provider === "google" ? this.env.GOOGLE_OAUTH_CLIENT_SECRET
        : this.env.NOTION_OAUTH_CLIENT_SECRET;
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }

  configured(provider: AgentPluginProvider): boolean {
    return this.credentials(provider) !== null;
  }

  authorizationUrl(provider: AgentPluginProvider, input: {
    redirectUri: string; state: string; codeChallenge: string; scopes: readonly string[];
  }): string {
    const credentials = this.credentials(provider);
    if (!credentials) throw new AgentOAuthProviderError("unavailable", "OAuth provider is not configured");
    if (provider === "notion") {
      // Notion picks permissions in its own consent screen: no scope and no PKCE parameters exist here.
      const url = new URL("https://api.notion.com/v1/oauth/authorize");
      url.searchParams.set("client_id", credentials.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("owner", "user");
      url.searchParams.set("state", input.state);
      return url.toString();
    }
    const url = new URL(provider === "github"
      ? "https://github.com/login/oauth/authorize"
      : "https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", credentials.clientId);
    url.searchParams.set("redirect_uri", input.redirectUri);
    url.searchParams.set("state", input.state);
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (provider === "github") {
      url.searchParams.set("scope", input.scopes.join(" "));
    } else {
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", ["openid", "email", ...input.scopes].join(" "));
      // offline + consent make Google return a refresh token so the agent can keep reading after one hour.
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
      url.searchParams.set("include_granted_scopes", "true");
    }
    return url.toString();
  }

  async exchangeCode(provider: AgentPluginProvider, input: {
    code: string; redirectUri: string; codeVerifier: string;
  }): Promise<AgentOAuthTokenSet> {
    const credentials = this.credentials(provider);
    if (!credentials) throw new AgentOAuthProviderError("unavailable", "OAuth provider is not configured");
    if (provider === "notion") {
      // Notion authenticates the client with HTTP Basic and takes a JSON body; it has no PKCE.
      const response = await this.send("https://api.notion.com/v1/oauth/token", {
        method: "POST",
        headers: this.notionTokenHeaders(credentials),
        body: JSON.stringify({ grant_type: "authorization_code", code: input.code, redirect_uri: input.redirectUri }),
      }, "exchange_failed");
      return this.parseTokens(response, "exchange_failed", NOTION_TOKEN_TTL_SECONDS);
    }
    const response = provider === "github"
      ? await this.send("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": USER_AGENT },
        body: JSON.stringify({
          client_id: credentials.clientId, client_secret: credentials.clientSecret, code: input.code,
          redirect_uri: input.redirectUri, code_verifier: input.codeVerifier,
        }),
      }, "exchange_failed")
      : await this.send("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: credentials.clientId, client_secret: credentials.clientSecret, code: input.code,
          redirect_uri: input.redirectUri, code_verifier: input.codeVerifier, grant_type: "authorization_code",
        }),
      }, "exchange_failed");
    return this.parseTokens(response, "exchange_failed");
  }

  async refresh(provider: AgentPluginProvider, refreshToken: string): Promise<AgentOAuthTokenSet> {
    const credentials = this.credentials(provider);
    if (!credentials) throw new AgentOAuthProviderError("unavailable", "OAuth provider is not configured");
    if (provider === "notion") {
      const response = await this.send("https://api.notion.com/v1/oauth/token", {
        method: "POST",
        headers: this.notionTokenHeaders(credentials),
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }),
      }, "unavailable");
      return this.parseTokens(response, "invalid_grant", NOTION_TOKEN_TTL_SECONDS);
    }
    const response = await this.send(
      provider === "github" ? "https://github.com/login/oauth/access_token" : "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
        body: new URLSearchParams({
          client_id: credentials.clientId, client_secret: credentials.clientSecret,
          refresh_token: refreshToken, grant_type: "refresh_token",
        }),
      },
      "unavailable",
    );
    return this.parseTokens(response, "invalid_grant");
  }

  async fetchAccount(provider: AgentPluginProvider, accessToken: string): Promise<string> {
    if (provider === "notion") {
      // The bot user carries the workspace it was installed into, which is what the user recognises.
      const response = await this.send("https://api.notion.com/v1/users/me", {
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`, accept: "application/json",
          "notion-version": NOTION_VERSION, "user-agent": USER_AGENT,
        },
      }, "identity_failed");
      if (!response.ok) throw new AgentOAuthProviderError("identity_failed", "Provider identity lookup failed");
      const body = await readJson(response);
      const account = text(record(body.bot).workspace_name) ?? text(body.name);
      if (!account) throw new AgentOAuthProviderError("identity_failed", "Provider identity is missing");
      return account.slice(0, 200);
    }
    const response = await this.send(
      provider === "github" ? "https://api.github.com/user" : "https://openidconnect.googleapis.com/v1/userinfo",
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`, accept: "application/vnd.github+json, application/json",
          "user-agent": USER_AGENT, "x-github-api-version": "2022-11-28",
        },
      },
      "identity_failed",
    );
    if (!response.ok) throw new AgentOAuthProviderError("identity_failed", "Provider identity lookup failed");
    const body = await readJson(response);
    const account = provider === "github" ? text(body.login) : text(body.email);
    if (!account) throw new AgentOAuthProviderError("identity_failed", "Provider identity is missing");
    return account.slice(0, 200);
  }

  async revoke(provider: AgentPluginProvider, token: string): Promise<void> {
    const credentials = this.credentials(provider);
    if (!credentials) return;
    // Notion documents no token revocation endpoint; users revoke the connection inside Notion.
    if (provider === "notion") return;
    try {
      if (provider === "github") {
        const basic = btoa(`${credentials.clientId}:${credentials.clientSecret}`);
        await this.send(`https://api.github.com/applications/${encodeURIComponent(credentials.clientId)}/grant`, {
          method: "DELETE",
          headers: { authorization: `Basic ${basic}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": USER_AGENT },
          body: JSON.stringify({ access_token: token }),
        }, "unavailable");
      } else {
        await this.send("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token }),
        }, "unavailable");
      }
    } catch {
      // Revocation is best effort; the local connection is removed regardless and the user can revoke in the provider UI.
    }
  }

  private notionTokenHeaders(credentials: { clientId: string; clientSecret: string }): Record<string, string> {
    return {
      authorization: `Basic ${btoa(`${credentials.clientId}:${credentials.clientSecret}`)}`,
      accept: "application/json",
      "content-type": "application/json",
      "notion-version": NOTION_VERSION,
      "user-agent": USER_AGENT,
    };
  }

  private async send(url: string, init: RequestInit, failure: "exchange_failed" | "identity_failed" | "unavailable"): Promise<Response> {
    let response: Response;
    try {
      // Cloudflare Workers fetch() rejects redirect: "error" with TypeError;
      // use "manual" and explicitly reject 3xx responses so redirects are never followed.
      response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      console.error("OAuth provider fetch failed", failure, err instanceof Error ? err.name : "unknown");
      throw new AgentOAuthProviderError(failure, "OAuth provider request failed");
    }
    if (response.status >= 300 && response.status < 400) {
      throw new AgentOAuthProviderError(failure, "OAuth provider returned an unexpected redirect");
    }
    return response;
  }

  private async parseTokens(
    response: Response,
    failure: "exchange_failed" | "invalid_grant",
    defaultTtlSeconds: number | null = null,
  ): Promise<AgentOAuthTokenSet> {
    const body = await readJson(response);
    const accessToken = text(body.access_token);
    if (!response.ok || !accessToken) {
      console.error("OAuth token exchange rejected", { status: response.status, error: text(body.error) ?? "no_access_token" });
      // 400/401 from a refresh means the grant was revoked or expired; anything else is transient.
      const revoked = failure === "invalid_grant" && (response.status === 400 || response.status === 401 || body.error === "invalid_grant");
      throw new AgentOAuthProviderError(revoked ? "invalid_grant" : failure === "invalid_grant" ? "unavailable" : failure,
        "OAuth token request failed");
    }
    const expires = typeof body.expires_in === "number" && body.expires_in > 0 ? Math.floor(body.expires_in) : defaultTtlSeconds;
    const scope = (text(body.scope) ?? "").replace(/,/g, " ").split(/\s+/).filter(Boolean).join(" ");
    return { accessToken, refreshToken: text(body.refresh_token), expiresInSeconds: expires, scope };
  }
}
