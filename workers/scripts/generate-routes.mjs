import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse } from "yaml";

const workspace = resolve(import.meta.dirname, "..");
const inventoryPath = resolve(workspace, "../docs/route-inventory.yaml");
const outputPath = resolve(workspace, "services/gateway/src/routes.generated.ts");
const policyPath = resolve(workspace, "../docs/auth-policy.yaml");
const policyOutputPath = resolve(workspace, "services/gateway/src/access-policy.generated.ts");
const catalogOutputPath = resolve(workspace, "services/gateway/src/service-catalog.generated.ts");
const ownerToService = {
  identity: "core",
  billing: "core",
  admin: "core",
  profile: "core",
  recitation: "core",
  agent: "agent",
  integration: "platform-integration",
  publishing: "content-automation",
  blogagent: "content-automation",
  automation: "content-automation",
  bloghtml: "bloghtml-preview",
  virtualpay: "payment",
};
const routeToService = {
  "admin-get-admin-virtual-pay-settings": "payment",
  "admin-put-admin-virtual-pay-settings": "payment",
};
const workersOwnedRoutes = [
  { method: "GET", path: "/api/cursor-themes", service: "core" },
  { method: "GET", path: "/api/cursor-themes/{id}", service: "core" },
  { method: "GET", path: "/api/cursor-themes/{id}/download", service: "core" },
  { method: "POST", path: "/api/cursor-themes/{id}/claim", service: "core" },
  { method: "POST", path: "/api/cursor-themes/{id}/purchase", service: "core" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/admin/cursor-themes", service: "core" })),
  { method: "PUT", path: "/api/admin/cursor-themes/{id}", service: "core" },
  { method: "GET", path: "/api/admin/cursor-themes/{id}/download", service: "core" },
  ...["init", "part", "complete", "abort"].map(action => ({ method: "POST", path: `/api/admin/cursor-themes/uploads/${action}`, service: "platform-integration" })),
  { method: "GET", path: "/api/public/cursor-packages/{storedName}", service: "platform-integration" },
  { method: "POST", path: "/api/agent/models/export", service: "agent" },
  { method: "POST", path: "/api/agent/speech/transcribe", service: "agent" },
  { method: "GET", path: "/api/agent/projects", service: "agent" },
  { method: "GET", path: "/api/blog/authors/{handle}", service: "content-automation" },
  { method: "POST", path: "/api/agent/projects", service: "agent" },
  { method: "GET", path: "/api/agent/projects/{id}/knowledge", service: "agent" },
  { method: "GET", path: "/api/agent/projects/{id}/documents", service: "agent" },
  { method: "PUT", path: "/api/agent/projects/{id}/documents", service: "agent" },
  { method: "POST", path: "/api/agent/projects/{id}/documents/review", service: "agent" },
  { method: "PUT", path: "/api/agent/conversations/{id}/project", service: "agent" },
  { method: "ANY", path: "/api/mcp/wechat_mp", service: "platform-integration" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/profile/task-email", service: "core" })),
  { method: "GET", path: "/api/bill-studio/templates", service: "core" },
  { method: "GET", path: "/api/bill-studio/entitlement", service: "core" },
  { method: "POST", path: "/api/bill-studio/fields", service: "core" },
  { method: "POST", path: "/api/bill-studio/preview", service: "core" },
  { method: "POST", path: "/api/bill-studio/export", service: "core" },
  { method: "GET", path: "/api/quick-links", service: "core" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/admin/quick-links", service: "core" })),
  ...["PUT", "DELETE"].map(method => ({ method, path: "/api/admin/quick-links/{id}", service: "core" })),
  { method: "GET", path: "/api/authenticator/accounts", service: "core" },
  { method: "POST", path: "/api/authenticator/accounts", service: "core" },
  { method: "POST", path: "/api/authenticator/accounts/import", service: "core" },
  { method: "PUT", path: "/api/authenticator/accounts/{id}", service: "core" },
  { method: "DELETE", path: "/api/authenticator/accounts/{id}", service: "core" },
  { method: "POST", path: "/api/authenticator/accounts/{id}/export", service: "core" },
  { method: "GET", path: "/api/auth/sms/config", service: "core" },
  { method: "POST", path: "/api/auth/sms/send", service: "core" },
  { method: "POST", path: "/api/auth/sms/login", service: "core" },
  { method: "POST", path: "/api/auth/phone/bind", service: "core" },
  { method: "POST", path: "/api/auth/phone/confirm-link", service: "core" },
  { method: "PUT", path: "/api/auth/email", service: "core" },
  ...["shared", "gateway", "core", "agent", "payment", "content-automation", "platform-integration", "bloghtml-preview", "sms"].flatMap(owner =>
    ["GET", "PUT"].map(method => ({ method, path: `/api/admin/settings/${owner}/{section}`, service: owner === "shared" || owner === "gateway" ? "core" : owner }))),
  { method: "POST", path: "/api/admin/services/bootstrap-config", service: "core" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/admin/services/registry", service: "core" })),
  ...["PUT", "DELETE"].map(method => ({ method, path: "/api/admin/services/registry/{id}", service: "core" })),
  { method: "GET", path: "/api/admin/services/registry/{id}/history", service: "core" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/admin/services/cloudflare-accounts", service: "core" })),
  ...["PUT", "DELETE"].map(method => ({ method, path: "/api/admin/services/cloudflare-accounts/{id}", service: "core" })),
  { method: "POST", path: "/api/admin/services/cloudflare-accounts/{id}/sync", service: "core" },
  { method: "GET", path: "/api/agent/config", service: "agent" },
  { method: "PUT", path: "/api/agent/config/preferences", service: "agent" },
  { method: "GET", path: "/api/agent/plugins", service: "agent" },
  { method: "POST", path: "/api/agent/plugins/oauth/complete", service: "agent" },
  { method: "GET", path: "/api/auth/github/callback", service: "agent" },
  { method: "GET", path: "/api/auth/google/callback", service: "agent" },
  { method: "GET", path: "/api/oauth/notion/callback", service: "agent" },
  { method: "POST", path: "/api/agent/plugins/{key}/install", service: "agent" },
  { method: "PUT", path: "/api/agent/plugins/{key}", service: "agent" },
  { method: "DELETE", path: "/api/agent/plugins/{key}", service: "agent" },
  { method: "GET", path: "/api/agent/conversations/{id}/context", service: "agent" },
  { method: "POST", path: "/api/agent/conversations/{id}/context", service: "agent" },
  { method: "POST", path: "/api/agent/conversations/{id}/rewind", service: "agent" },
  { method: "GET", path: "/api/agent/conversations/{id}/galleries/{galleryId}/{position}", service: "agent" },
  { method: "GET", path: "/api/agent/conversations/attachments/{id}/content", service: "agent" },
  { method: "POST", path: "/api/agent/conversations/attachments/{id}/preview", service: "agent" },
  { method: "GET", path: "/api/admin/billing/settings", service: "core" },
  { method: "GET", path: "/api/admin/runtime-settings/shared", service: "core" },
  { method: "PUT", path: "/api/admin/runtime-settings/shared", service: "core" },
  { method: "POST", path: "/api/admin/runtime-settings/shared/sync", service: "core" },
  { method: "GET", path: "/api/admin/runtime-settings/gateway", service: "core" },
  { method: "PUT", path: "/api/admin/runtime-settings/gateway", service: "core" },
  { method: "GET", path: "/api/admin/runtime-settings/core", service: "core" },
  { method: "PUT", path: "/api/admin/runtime-settings/core", service: "core" },
  { method: "GET", path: "/api/admin/runtime-settings/agent", service: "agent" },
  { method: "PUT", path: "/api/admin/runtime-settings/agent", service: "agent" },
  { method: "GET", path: "/api/admin/runtime-settings/payment", service: "payment" },
  { method: "PUT", path: "/api/admin/runtime-settings/payment", service: "payment" },
  { method: "GET", path: "/api/admin/runtime-settings/content-automation", service: "content-automation" },
  { method: "PUT", path: "/api/admin/runtime-settings/content-automation", service: "content-automation" },
  { method: "GET", path: "/api/admin/runtime-settings/platform-integration", service: "platform-integration" },
  { method: "PUT", path: "/api/admin/runtime-settings/platform-integration", service: "platform-integration" },
  { method: "GET", path: "/api/admin/runtime-settings/bloghtml-preview", service: "bloghtml-preview" },
  { method: "PUT", path: "/api/admin/runtime-settings/bloghtml-preview", service: "bloghtml-preview" },
  { method: "GET", path: "/api/admin/runtime-settings/sms", service: "sms" },
  { method: "PUT", path: "/api/admin/runtime-settings/sms", service: "sms" },
  ...["shared", "gateway", "core", "agent", "payment", "content-automation", "platform-integration", "bloghtml-preview", "sms"].map(owner => ({
    method: "POST",
    path: `/api/admin/runtime-settings/${owner}/reveal`,
    service: owner === "shared" || owner === "gateway" ? "core" : owner,
  })),
  { method: "GET", path: "/api/admin/services/topology", service: "core" },
  { method: "GET", path: "/api/admin/services/traffic", service: "core" },
  { method: "PUT", path: "/api/admin/services/*/governance", service: "core" },
  ...["GET", "DELETE"].map(method => ({ method, path: "/api/admin/system-logs", service: "core" })),
  { method: "GET", path: "/api/admin/operations/overview", service: "core" },
  { method: "GET", path: "/api/admin/operations/ledger", service: "core" },
  { method: "GET", path: "/api/admin/users/*/overview", service: "core" },
  { method: "POST", path: "/api/admin/users/*/points-grants", service: "core" },
  { method: "POST", path: "/api/admin/users/*/points-deductions", service: "core" },
  { method: "POST", path: "/api/admin/users/*/subscription-grants", service: "core" },
  { method: "GET", path: "/api/admin/operations/agent", service: "agent" },
  { method: "GET", path: "/api/admin/agent-conversations", service: "agent" },
  { method: "GET", path: "/api/admin/agent-conversations/*", service: "agent" },
  { method: "GET", path: "/api/admin/operations/payment", service: "payment" },
  { method: "GET", path: "/api/admin/operations/content", service: "content-automation" },
  { method: "POST", path: "/api/admin/blog/categories", service: "content-automation" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/admin/domains", service: "content-automation" })),
  { method: "POST", path: "/api/admin/domains/batch", service: "content-automation" },
  ...["PUT", "DELETE"].map(method => ({ method, path: "/api/admin/domains/{id}", service: "content-automation" })),
  ...["GET", "POST"].map(method => ({ method, path: "/api/admin/domain-providers", service: "content-automation" })),
  ...["PUT", "DELETE"].map(method => ({ method, path: "/api/admin/domain-providers/{id}", service: "content-automation" })),
  { method: "POST", path: "/api/admin/domain-providers/{id}/password", service: "content-automation" },
  { method: "GET", path: "/api/admin/mail", service: "platform-integration" },
  { method: "PUT", path: "/api/admin/mail", service: "platform-integration" },
  { method: "GET", path: "/api/admin/mail/logs", service: "platform-integration" },
  { method: "GET", path: "/api/admin/miniprogram-release/settings", service: "platform-integration" },
  { method: "PUT", path: "/api/admin/miniprogram-release/settings", service: "platform-integration" },
  { method: "GET", path: "/api/admin/miniprogram-release/jobs", service: "platform-integration" },
  { method: "POST", path: "/api/admin/miniprogram-release/jobs", service: "platform-integration" },
  { method: "POST", path: "/api/miniprogram-release/jobs/*/claim", service: "platform-integration" },
  { method: "POST", path: "/api/miniprogram-release/jobs/*/complete", service: "platform-integration" },

  { method: "GET", path: "/api/agent/presentations/*", service: "agent" },
  { method: "POST", path: "/api/agent/presentations/*/revise", service: "agent" },
  { method: "POST", path: "/api/agent/presentations/*/retry", service: "agent" },
  { method: "POST", path: "/api/agent/presentations/*/cancel", service: "agent" },
  { method: "GET", path: "/api/agent/memories", service: "agent" },
  { method: "POST", path: "/api/agent/memories", service: "agent" },
  { method: "PUT", path: "/api/agent/memories/*", service: "agent" },
  { method: "DELETE", path: "/api/agent/memories/*", service: "agent" },
  { method: "GET", path: "/api/admin/agent-web-search", service: "agent" },
  { method: "PUT", path: "/api/admin/agent-web-search", service: "agent" },
  { method: "POST", path: "/api/admin/agent-web-search/test", service: "agent" },
  { method: "POST", path: "/api/admin/agent-web-search/keys", service: "agent" },
  { method: "PUT", path: "/api/admin/agent-web-search/keys/{id}", service: "agent" },
  { method: "DELETE", path: "/api/admin/agent-web-search/keys/{id}", service: "agent" },
  { method: "POST", path: "/api/admin/agent-web-search/keys/{id}/test", service: "agent" },
  { method: "POST", path: "/api/admin/agent-web-search/keys/{id}/console-session", service: "agent" },
  { method: "GET", path: "/api/admin/document-service/info", service: "agent" },
  { method: "GET", path: "/api/admin/code-sandbox/info", service: "agent" },
  { method: "POST", path: "/api/admin/code-sandbox/test", service: "agent" },
  { method: "GET", path: "/api/admin/cloud-credentials", service: "agent" },
  ...["PUT", "DELETE"].map(method => ({ method, path: "/api/admin/cloud-credentials/{id}", service: "agent" })),
  { method: "POST", path: "/api/admin/cloud-credentials/import-spaces", service: "agent" },
  { method: "POST", path: "/api/admin/cloud-credentials/import-phone", service: "core" },
  ...["spaces", "rules", "files", "audit", "status", "credentials"].map(resource => ({ method: "GET", path: "/api/admin/storage/" + resource, service: "agent" })),
  ...["spaces/{id}", "rules/{id}", "credentials/{id}"].map(resource => ({ method: "PUT", path: "/api/admin/storage/" + resource, service: "agent" })),
  { method: "POST", path: "/api/admin/storage/spaces/{id}/test", service: "agent" },
  { method: "GET", path: "/api/admin/storage/spaces/{id}/objects", service: "agent" },
  { method: "PUT", path: "/api/admin/storage/spaces/{id}/directories", service: "agent" },
  { method: "DELETE", path: "/api/admin/storage/spaces/{id}/directories", service: "agent" },
  { method: "POST", path: "/api/admin/storage/files/{id}/download", service: "agent" },
  { method: "POST", path: "/api/admin/storage/files/{id}/reconcile", service: "agent" },
  { method: "DELETE", path: "/api/admin/storage/files/{id}", service: "agent" },
  { method: "POST", path: "/api/admin/document-service/test-docx", service: "agent" },
  { method: "POST", path: "/api/admin/document-service/test-pdf", service: "agent" },
  { method: "POST", path: "/api/payment-handoffs", service: "core" },
  { method: "GET", path: "/api/payment-handoffs/*", service: "core" },
  { method: "POST", path: "/api/payment-handoffs/*", service: "core" },
  { method: "GET", path: "/api/virtual-pay/orders", service: "payment" },
  { method: "GET", path: "/api/virtual-pay/orders/*/refund-quote", service: "payment" },
  { method: "GET", path: "/api/virtual-pay/orders/*/refund-status", service: "payment" },
  { method: "POST", path: "/api/virtual-pay/orders/*/refund", service: "payment" },
  { method: "POST", path: "/api/admin/model-providers/test", service: "core" },
  { method: "POST", path: "/api/admin/model-providers/test-image-edit", service: "core" },
  { method: "POST", path: "/api/admin/model-providers/balance", service: "core" },
  { method: "GET", path: "/api/admin/model-providers/*/balance", service: "core" },
  { method: "POST", path: "/api/admin/feature-model-configs/*/test", service: "core" },
  { method: "GET", path: "/api/public/blog/media/*/*/*/*", service: "content-automation" },
  { method: "GET", path: "/api/public/files/*", service: "platform-integration" },
  { method: "GET", path: "/api/alipay/products", service: "payment" },
  { method: "POST", path: "/api/alipay/orders", service: "payment" },
  { method: "GET", path: "/api/alipay/orders/*", service: "payment" },
  { method: "POST", path: "/api/alipay/orders/*/reconcile", service: "payment" },
  { method: "POST", path: "/api/alipay/orders/*/close", service: "payment" },
  { method: "POST", path: "/api/alipay/notify", service: "payment" },
  { method: "POST", path: "/api/admin/alipay/orders/*/refund", service: "payment" },
  { method: "GET", path: "/api/admin/alipay/orders/*/refund-status", service: "payment" },
  // 今日爆款选题（content-automation）：用户 API 经 Gateway，内部 /internal/* 不暴露。
  { method: "GET", path: "/api/hot-topics/boards", service: "content-automation" },
  { method: "GET", path: "/api/hot-topics/saved", service: "content-automation" },
  { method: "POST", path: "/api/hot-topics/saved", service: "content-automation" },
  { method: "DELETE", path: "/api/hot-topics/saved/{id}", service: "content-automation" },
  { method: "GET", path: "/api/blog-plan-series", service: "content-automation" },
  { method: "POST", path: "/api/blog-plan-series", service: "content-automation" },
  { method: "ANY", path: "/api/blog-plan-series/**", service: "content-automation" },
  { method: "GET", path: "/api/blog/posts/{id}/like", service: "content-automation" },
  { method: "PUT", path: "/api/blog/posts/{id}/like", service: "content-automation" },
  { method: "DELETE", path: "/api/blog/posts/{id}/like", service: "content-automation" },
  // 平台账号下的文章删除：平台上的文章可能从没经过本站，所以不挂在本站文章 id 上。
  { method: "DELETE", path: "/api/blog/posts/mine/{platform}/articles", service: "content-automation" },
  { method: "POST", path: "/api/publishing/csdn/connection/test", service: "platform-integration" },
  { method: "POST", path: "/api/publishing/juejin/connection/test", service: "platform-integration" },
  { method: "POST", path: "/api/publishing/wechat_mp/connection/test", service: "platform-integration" },
  { method: "GET", path: "/api/publishing/wechat_mp/config", service: "platform-integration" },
  { method: "PUT", path: "/api/publishing/wechat_mp/config", service: "platform-integration" },
  { method: "GET", path: "/api/wechat-mp/webhook/*", service: "platform-integration" },
  { method: "POST", path: "/api/wechat-mp/webhook/*", service: "platform-integration" },
  { method: "POST", path: "/api/publishing/{platform:csdn|juejin|wechat_mp|weibo|zhihu|baijiahao|cnblogs|douyin|xiaohongshu|toutiao|51cto|jianshu|segmentfault|oschina|bilibili|tencent_dev|aliyun_dev}/authorization/extension/*/cancel", service: "platform-integration" },
  { method: "POST", path: "/api/publishing/{platform:csdn|juejin|wechat_mp|weibo|zhihu|baijiahao|cnblogs|douyin|xiaohongshu|toutiao|51cto|jianshu|segmentfault|oschina|bilibili|tencent_dev|aliyun_dev}/authorization/extension/*/complete", service: "platform-integration" },
  // HeroSMS 接码（sms）：用户 API 经 Gateway，内部 /internal/* 不暴露。
  { method: "GET", path: "/api/sms/config", service: "sms" },
  { method: "GET", path: "/api/sms/offers", service: "sms" },
  { method: "GET", path: "/api/sms/services", service: "sms" },
  { method: "GET", path: "/api/sms/countries", service: "sms" },
  { method: "POST", path: "/api/admin/sms/provider-test", service: "sms" },
  ...["GET", "POST"].map(method => ({ method, path: "/api/sms/activations", service: "sms" })),
  ...["GET", "DELETE"].map(method => ({ method, path: "/api/sms/activations/{id}", service: "sms" })),
  ...["finish", "cancel", "replace", "reactivate", "prolong", "resend"].map(action => ({ method: "POST", path: `/api/sms/activations/{id}/${action}`, service: "sms" })),
  { method: "GET", path: "/api/sms/activations/{id}/reactivate/options", service: "sms" },
  { method: "GET", path: "/api/sms/activations/{id}/prolong/options", service: "sms" },
  { method: "GET", path: "/api/sms/activations/{id}/prolong/history", service: "sms" },
  { method: "GET", path: "/api/sms/activations/{id}/otp", service: "sms" },
];

const inventory = parse(await readFile(inventoryPath, "utf8"));
const policy = parse(await readFile(policyPath, "utf8"));
const rows = [];
for (const route of inventory.routes ?? []) {
  const service = routeToService[route.id] ?? ownerToService[route.logical_owner];
  const path = route.path;
  if (!service || typeof path !== "string") continue;
  if (path.startsWith("/internal/") || path.startsWith("/api/internal/")) continue;

  rows.push({
    method: String(route.http_method ?? "ANY").toUpperCase(),
    path,
    service,
  });
}
rows.push(...workersOwnedRoutes);

const unique = new Map();
for (const route of rows) {
  const key = `${route.method} ${route.path}`;
  const current = unique.get(key);
  if (current && current.service !== route.service) {
    throw new Error(`Gateway route has multiple owners: ${key} -> ${current.service}, ${route.service}`);
  }
  unique.set(key, route);
}

const routes = [...unique.values()].sort((left, right) => {
  const specificity = (route) => route.path
    .replace(/\{[^}]+\}/g, "")
    .replace(/\*+/g, "")
    .length;
  return specificity(right) - specificity(left)
    || Number(left.method === "ANY") - Number(right.method === "ANY")
    || left.path.localeCompare(right.path);
});

const content = [
  "// Generated from docs/route-inventory.yaml by scripts/generate-routes.mjs.",
  "// Do not edit this file directly; internal-only and excluded domains are filtered by the generator.",
  "export const ROUTES =",
  `${JSON.stringify(routes, null, 2)} as const;`,
  "",
].join("\n");

const policyGroups = [
  "preflight",
  "mcp_oauth",
  "excluded",
  "prefix_rules",
  "explicit_private_get",
  "explicit_public_write",
  "public_get",
  "public_non_api",
  "streams",
  "protected",
];
const accessPolicy = Object.fromEntries(policyGroups.map((group) => [group, policy[group] ?? []]));
accessPolicy.default = policy.default;
const policyContent = [
  "// Generated from docs/auth-policy.yaml by scripts/generate-routes.mjs.",
  "// Do not edit this file directly; auth-policy.yaml is the single source of truth.",
  "export const ACCESS_POLICY =",
  `${JSON.stringify(accessPolicy, null, 2)} as const;`,
  "",
].join("\n");

function parseJsonc(source) {
  let json = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (ch === "\n" || ch === "\r") {
        lineComment = false;
        json += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        i += 1;
      } else if (ch === "\n" || ch === "\r") {
        json += ch;
      }
      continue;
    }
    if (inString) {
      json += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      json += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      let k = i + 1;
      while (/\s/.test(source[k] ?? "")) k += 1;
      if (source[k] === "}" || source[k] === "]") continue;
    }
    json += ch;
  }
  return JSON.parse(json);
}

const workerCatalogOrder = [
  "gateway",
  "core",
  "agent",
  "payment",
  "platform-integration",
  "content-automation",
  "bloghtml-preview",
  "sms",
];
const sharedInheritedServices = new Set([
  "core",
  "agent",
  "content-automation",
  "platform-integration",
  "bloghtml-preview",
]);

function extractRoutePrefix(routePath) {
  const segments = routePath.split("/").filter(Boolean);
  if (segments[0] === "api" && segments[1] === "admin" && segments[2]) {
    return `/api/admin/${segments[2]}`;
  }
  if (segments[0] === "api" && segments[1]) {
    return `/api/${segments[1]}`;
  }
  return segments[0] ? `/${segments[0]}` : "/";
}

const catalogEntries = [];
for (const name of workerCatalogOrder) {
  const wranglerPath = resolve(workspace, `services/${name}/wrangler.jsonc`);
  const wrangler = parseJsonc(await readFile(wranglerPath, "utf8"));
  const ownedRoutes = name === "gateway"
    ? []
    : routes.filter((r) => r.service === name);
  const prefixes = [...new Set(ownedRoutes.map((r) => extractRoutePrefix(r.path)))].sort();
  const d1 = wrangler.d1_databases?.[0] ?? null;
  const serviceBindings = (wrangler.services ?? []).map((b) =>
    String(b.service ?? "").replace(/^dinqor-/, ""),
  );
  const durableObjects = (wrangler.durable_objects?.bindings ?? []).map((b) => String(b.name));
  catalogEntries.push({
    name,
    workerName: String(wrangler.name ?? `dinqor-${name}`),
    kind: name === "gateway" ? "gateway" : "worker",
    port: Number(wrangler.dev?.port ?? 0) || null,
    placementRegion: wrangler.placement?.region ?? null,
    hasDatabase: Boolean(d1),
    databaseName: d1 ? String(d1.database_name).replace(/-local$/, "") : null,
    crons: Array.isArray(wrangler.triggers?.crons) ? wrangler.triggers.crons : [],
    durableObjects,
    serviceBindings,
    supportsRuntimeSettings: true,
    configOwner: name,
    inheritsSharedSettings: sharedInheritedServices.has(name),
    publicRouteCount: name === "gateway" ? routes.length : ownedRoutes.length,
    routePrefixes: prefixes,
    sampleRoutes: ownedRoutes.slice(0, 12).map((r) => ({ method: r.method, path: r.path })),
  });
}

catalogEntries.push({
  name: "ppt-renderer",
  workerName: "dinqor-ppt-renderer",
  kind: "external",
  port: 8080,
  placementRegion: null,
  hasDatabase: false,
  databaseName: null,
  crons: [],
  durableObjects: [],
  serviceBindings: [],
  supportsRuntimeSettings: false,
  configOwner: "agent",
  inheritsSharedSettings: false,
  publicRouteCount: 0,
  routePrefixes: ["/v1/render", "/v1/normalize-image"],
  sampleRoutes: [
    { method: "POST", path: "/v1/render" },
    { method: "POST", path: "/v1/normalize-image" },
  ],
});

catalogEntries.push({
  name: "document-converter",
  workerName: "dinqor-document-converter",
  kind: "external",
  port: 8080,
  placementRegion: null,
  hasDatabase: false,
  databaseName: null,
  crons: [],
  durableObjects: [],
  serviceBindings: [],
  supportsRuntimeSettings: false,
  configOwner: "agent",
  inheritsSharedSettings: false,
  publicRouteCount: 0,
  routePrefixes: ["/v1/info", "/v1/convert", "/v1/generate"],
  sampleRoutes: [
    { method: "GET", path: "/v1/info" },
    { method: "POST", path: "/v1/convert" },
    { method: "POST", path: "/v1/generate" },
  ],
});

catalogEntries.push({
  name: "code-sandbox",
  workerName: "dinqor-code-sandbox",
  kind: "external",
  port: 8080,
  placementRegion: null,
  hasDatabase: false,
  databaseName: null,
  crons: [],
  durableObjects: [],
  serviceBindings: [],
  supportsRuntimeSettings: false,
  configOwner: "agent",
  inheritsSharedSettings: false,
  publicRouteCount: 0,
  routePrefixes: ["/health", "/v1/sandbox/info", "/v1/sandbox/execute"],
  sampleRoutes: [
    { method: "GET", path: "/v1/sandbox/info" },
    { method: "POST", path: "/v1/sandbox/execute" },
  ],
});

catalogEntries.push({
  name: "storage",
  workerName: "dinqor-storage",
  kind: "external",
  port: 8090,
  placementRegion: null,
  hasDatabase: true,
  databaseName: "SQLite",
  crons: [],
  durableObjects: [],
  serviceBindings: [],
  supportsRuntimeSettings: false,
  configOwner: "shared",
  inheritsSharedSettings: false,
  publicRouteCount: 0,
  routePrefixes: ["/health", "/v1/files", "/v1/documents"],
  sampleRoutes: [{ method: "GET", path: "/health" }],
});

const catalogContent = [
  "// Generated from services/*/wrangler.jsonc and docs/route-inventory.yaml by scripts/generate-routes.mjs.",
  "// Do not edit this file directly.",
  "export const SERVICE_CATALOG =",
  `${JSON.stringify(catalogEntries, null, 2)} as const;`,
  "",
].join("\n");

if (process.argv.includes("--check")) {
  let existing = "";
  try {
    existing = await readFile(outputPath, "utf8");
  } catch {
    // A missing generated file is reported by the same stale-output error below.
  }
  if (existing !== content) {
    console.error("Gateway route manifest is stale. Run `pnpm generate:routes`.");
    process.exitCode = 1;
  }
  let existingPolicy = "";
  try {
    existingPolicy = await readFile(policyOutputPath, "utf8");
  } catch {
    // A missing generated policy uses the same stale-output error below.
  }
  if (existingPolicy !== policyContent) {
    console.error("Gateway access policy is stale. Run `pnpm generate:routes`.");
    process.exitCode = 1;
  }
  let existingCatalog = "";
  try {
    existingCatalog = await readFile(catalogOutputPath, "utf8");
  } catch {
    // A missing generated service catalog uses the same stale-output error below.
  }
  if (existingCatalog !== catalogContent) {
    console.error("Gateway service catalog is stale. Run `pnpm generate:routes`.");
    process.exitCode = 1;
  }
} else {
  await writeFile(outputPath, content, "utf8");
  await writeFile(policyOutputPath, policyContent, "utf8");
  await writeFile(catalogOutputPath, catalogContent, "utf8");
  console.log(`Generated ${routes.length} public routes and ${catalogEntries.length} service catalog entries for the Worker Gateway.`);
}
