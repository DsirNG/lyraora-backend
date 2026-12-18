import { LOCAL_PUBLISH_PLATFORMS } from "./agent-tool-definitions.js";

export type AgentPluginCategory = "creation" | "development" | "productivity" | "communication";
export type AgentPluginKind = "PLATFORM" | "OAUTH";
export type AgentPluginAvailability = "AVAILABLE" | "COMING_SOON";
export type AgentPluginAccess = "READ" | "WRITE";

export interface AgentPluginCapability {
  key: string;
  access: AgentPluginAccess;
  /** Built-in Agent tools this capability unlocks; a tool is visible when ANY of its capabilities is granted. */
  tools: readonly string[];
  /** Outbound publish platforms this capability unlocks for publish_post. */
  publishPlatforms?: readonly string[];
  /** OAuth scopes the provider must grant for this capability (OAUTH plugins only). */
  scopes?: readonly string[];
}

export interface AgentPluginDefinition {
  key: string;
  category: AgentPluginCategory;
  kind: AgentPluginKind;
  status: AgentPluginAvailability;
  version: string;
  /** OAuth provider for third-party plugins; null for platform-owned plugins. */
  provider: "github" | "notion" | "linear" | "google" | null;
  /**
   * Static availability. OAUTH plugins are downgraded to COMING_SOON at runtime while the
   * server has no OAuth credentials configured for their provider.
   */
  /** Platform plugins without an install row behave as fully granted so existing behaviour is unchanged. */
  defaultInstalled: boolean;
  capabilities: readonly AgentPluginCapability[];
}

export const PLATFORM_PLUGIN_KEY = "dinqor";

const GITHUB_READ_TOOLS = ["github_list_repos", "github_search_issues", "github_get_issue"] as const;

/**
 * Server-side plugin catalog. It is language-agnostic on purpose: the frontend owns every
 * display text (name, description, examples) through i18n and only receives stable keys here.
 */
export const AGENT_PLUGIN_CATALOG: readonly AgentPluginDefinition[] = [
  {
    key: PLATFORM_PLUGIN_KEY,
    category: "creation",
    kind: "PLATFORM",
    status: "AVAILABLE",
    version: "0.1.0",
    provider: null,
    defaultInstalled: true,
    capabilities: [
      { key: "blog_read", access: "READ", tools: ["query_posts", "get_blog_post", "query_media_assets", "query_unsynced_posts"] },
      { key: "blog_write", access: "WRITE", tools: ["create_blog_draft", "update_blog_draft", "blog_generate"] },
      { key: "publish_csdn", access: "WRITE", tools: ["publish_post", "query_platform_connections", "query_unsynced_posts"], publishPlatforms: ["csdn"] },
      { key: "publish_juejin", access: "WRITE", tools: ["publish_post", "query_platform_connections", "query_unsynced_posts"], publishPlatforms: ["juejin"] },
      { key: "publish_wechat", access: "WRITE", tools: ["sync_wechat_pictures", "publish_post", "query_platform_connections", "query_unsynced_posts"], publishPlatforms: ["wechat_mp"] },
      { key: "publish_local", access: "WRITE", tools: ["publish_post", "query_platform_connections", "query_unsynced_posts"], publishPlatforms: [...LOCAL_PUBLISH_PLATFORMS] },
    ],
  },
  {
    key: "github", category: "development", kind: "OAUTH", status: "AVAILABLE", version: "0.1.0", provider: "github", defaultInstalled: false,
    capabilities: [
      // Public-only keeps the token to identity scope; GitHub then returns public data only.
      { key: "github_read_public", access: "READ", scopes: ["read:user"], tools: GITHUB_READ_TOOLS },
      // GitHub OAuth Apps have no read-only private scope: `repo` is broad, Lyraora only registers read tools.
      { key: "github_read_private", access: "READ", scopes: ["read:user", "repo"], tools: GITHUB_READ_TOOLS },
    ],
  },
  {
    // Notion scopes live on the connection itself (capabilities are chosen in Notion's consent screen),
    // so the capability list carries no OAuth scopes and the read grant is what gates the tools.
    key: "notion", category: "productivity", kind: "OAUTH", status: "AVAILABLE", version: "0.1.0", provider: "notion", defaultInstalled: false,
    capabilities: [
      { key: "notion_read", access: "READ", tools: ["notion_search", "notion_get_page", "notion_query_database"] },
    ],
  },
  { key: "linear", category: "development", kind: "OAUTH", status: "COMING_SOON", version: "0.0.0", provider: "linear", defaultInstalled: false, capabilities: [] },
  {
    key: "gmail", category: "communication", kind: "OAUTH", status: "AVAILABLE", version: "0.1.0", provider: "google", defaultInstalled: false,
    capabilities: [
      { key: "gmail_read", access: "READ", scopes: ["https://www.googleapis.com/auth/gmail.readonly"], tools: ["gmail_search_messages", "gmail_get_message"] },
    ],
  },
  { key: "google_drive", category: "productivity", kind: "OAUTH", status: "COMING_SOON", version: "0.0.0", provider: "google", defaultInstalled: false, capabilities: [] },
  {
    key: "google_calendar", category: "productivity", kind: "OAUTH", status: "AVAILABLE", version: "0.1.0", provider: "google", defaultInstalled: false,
    capabilities: [
      {
        key: "google_calendar_read",
        access: "READ",
        scopes: [
          "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
          "https://www.googleapis.com/auth/calendar.events.readonly",
          "https://www.googleapis.com/auth/calendar.freebusy",
        ],
        tools: [
          "google_calendar_list",
          "google_calendar_list_events",
          "google_calendar_search_events",
          "google_calendar_freebusy",
        ],
      },
    ],
  },
];

export function findAgentPlugin(key: string): AgentPluginDefinition | undefined {
  return AGENT_PLUGIN_CATALOG.find((plugin) => plugin.key === key);
}
