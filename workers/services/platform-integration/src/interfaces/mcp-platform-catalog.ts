/**
 * Single source of truth for every MCP server this deployment unit publishes.
 *
 * <p>Path routing, OAuth resource scopes, the enable flag and the server name reported during
 * {@code initialize} all derive from this table, so a new publishing platform only needs one entry
 * here plus its own tool list. Keeping the flag name next to the path prevents the two from drifting
 * apart, which is how a server ends up reachable but permanently disabled.</p>
 */
export const MCP_SERVER_KEYS = ["unified", "blog", "csdn", "juejin", "wechat_mp", "dual"] as const;

export type McpServerKey = typeof MCP_SERVER_KEYS[number];

export interface McpServerDefinition {
  key: McpServerKey;
  /** Public paths served by this worker; the first entry is the canonical one. */
  paths: readonly string[];
  /** Environment flag that turns the server on. */
  flag: string;
  /** Scopes a client must hold to call any tool on this server. */
  scopes: readonly string[];
  /** Name reported in the MCP `initialize` result. */
  serverName: string;
}

export const MCP_SERVERS: readonly McpServerDefinition[] = [
  {
    key: "unified",
    paths: ["/mcp"],
    flag: "MCP_UNIFIED_ENABLED",
    scopes: [
      "workspace:read",
      "workspace:write",
      "blog:read",
      "blog:write",
      "csdn:status",
      "csdn:publish",
      "juejin:status",
      "juejin:publish",
      "wechat_mp:status",
      "wechat_mp:publish",
      "publish:dual",
    ],
    serverName: "dinqorai-mcp",
  },
  {
    key: "blog",
    paths: ["/api/mcp"],
    flag: "MCP_BLOG_ENABLED",
    scopes: ["blog:read", "blog:write"],
    serverName: "xander-blog",
  },
  {
    key: "csdn",
    paths: ["/api/mcp/csdn"],
    flag: "MCP_CSDN_ENABLED",
    scopes: ["csdn:status", "csdn:publish"],
    serverName: "xander-csdn",
  },
  {
    key: "juejin",
    paths: ["/api/mcp/juejin"],
    flag: "MCP_JUEJIN_ENABLED",
    scopes: ["juejin:status", "juejin:publish", "blog:write"],
    serverName: "xander-juejin",
  },
  {
    key: "wechat_mp",
    paths: ["/api/mcp/wechat_mp"],
    flag: "MCP_WECHAT_MP_ENABLED",
    scopes: ["wechat_mp:status", "wechat_mp:publish", "blog:write"],
    serverName: "xander-wechat-mp",
  },
  {
    key: "dual",
    paths: ["/api/mcp/dual"],
    flag: "MCP_DUAL_ENABLED",
    scopes: ["publish:dual", "blog:write", "csdn:publish"],
    serverName: "xander-dual-publish",
  },
];

const SERVER_BY_PATH = new Map<string, McpServerDefinition>(
  MCP_SERVERS.flatMap((server) => server.paths.map((path) => [path, server] as const)),
);

/** Every path any server answers on; the OAuth resource check accepts exactly this set. */
export const MCP_SERVER_PATHS: readonly string[] =
  MCP_SERVERS.flatMap((server) => server.paths);

/** Resolves the server that owns a request path, or null when the path is not an MCP endpoint. */
export function mcpServerFor(path: string): McpServerDefinition | null {
  return SERVER_BY_PATH.get(path) ?? null;
}

export function isMcpServerPath(path: string): boolean {
  return SERVER_BY_PATH.has(path);
}

/** Every scope any server may request; the authorization endpoint rejects anything outside this set. */
export const MCP_SUPPORTED_SCOPES: readonly string[] = [
  ...new Set(MCP_SERVERS.flatMap((server) => server.scopes)),
];

/** Scopes the OAuth resource metadata advertises for a protected resource path. */
export const MCP_RESOURCE_SCOPES: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(MCP_SERVERS.flatMap((server) => server.paths.map((path) => [path, server.scopes])));

/** Reads the enable flags off the environment; an unset flag stays off. */
export function mcpServerFlags(env: Record<string, unknown>): Record<McpServerKey, boolean> {
  return Object.fromEntries(
    MCP_SERVERS.map((server) => [server.key, env[server.flag] === "true"]),
  ) as Record<McpServerKey, boolean>;
}
