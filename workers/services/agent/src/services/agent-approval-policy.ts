export type AgentApprovalMode = "ask" | "smart" | "full_access";

const CLOUD_PUBLISH_PLATFORMS = new Set(["csdn", "juejin", "wechat_mp"]);
const HIGH_RISK_MCP_NAME = /(?:delete|remove|drop|destroy|publish|send|pay|transfer|revoke)/i;

export function isValidApprovalMode(value: unknown): value is AgentApprovalMode {
  return value === "ask" || value === "smart" || value === "full_access";
}

export function normalizeApprovalMode(value: unknown): AgentApprovalMode {
  return isValidApprovalMode(value) ? value : "ask";
}

/**
 * Decides whether a tool call must pause for explicit user approval under the user's chosen approvalMode.
 * Browser-extension local publishing platforms always require interactive approval because the extension runs locally.
 */
export function shouldRequireApproval(
  mode: AgentApprovalMode,
  kind: "publish_post" | "mcp_remote" | "content_mutation",
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  if (kind === "publish_post") {
    const platform = typeof args.platform === "string" ? args.platform.trim().toLowerCase() : "";
    if (!CLOUD_PUBLISH_PLATFORMS.has(platform)) return true;
    if (mode === "full_access") return false;
    if (mode === "smart") return platform !== "wechat_mp";
    return true;
  }
  if (mode === "full_access") return false;
  if (mode === "ask") return true;
  if (kind === "mcp_remote") {
    return HIGH_RISK_MCP_NAME.test(toolName);
  }
  if (toolName === "send_email") return true;
  const action = typeof args.action === "string" ? args.action.trim().toUpperCase() : "";
  if (toolName === "update_plan" && ["DELETE", "CANCEL", "CANCELLED"].includes(action)) return true;
  if (toolName === "update_email_reminder" && action === "DELETE") return true;
  return false;
}

/** Scope is one authorized turn. The journal and dispatcher must agree about who owns the intent. */
export function approvalRequiredForCall(
  mode: AgentApprovalMode,
  name: string,
  args: Record<string,unknown>,
  remoteName: string | undefined,
  contentNeedsApproval: boolean,
): boolean {
  if (name === "get_user_location") return true;
  if (name === "publish_post") return shouldRequireApproval(mode,"publish_post",name,args);
  if (name.startsWith("mcp__")) return !remoteName || shouldRequireApproval(mode,"mcp_remote",remoteName,args);
  return contentNeedsApproval && shouldRequireApproval(mode,"content_mutation",name,args);
}
