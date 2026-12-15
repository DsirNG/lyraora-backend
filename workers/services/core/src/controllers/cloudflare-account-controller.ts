import { adminSuccess, apiError, type D1Binding } from "@dinqor/worker-runtime";
import type { CloudflarePlanTier } from "../interfaces/cloudflare-account.js";
import {
  resolveCloudflareAccountIdentity,
  syncCloudflareAccountSnapshot,
} from "../mappers/cloudflare-api-mapper.js";
import {
  D1CloudflareAccountMapper,
  decryptCloudflareToken,
  encryptCloudflareToken,
} from "../mappers/d1-cloudflare-account-mapper.js";

const COLLECTION_PATH = "/api/admin/services/cloudflare-accounts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, maxLen: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function parsePlanTier(value: unknown): CloudflarePlanTier {
  return value === "paid" ? "paid" : "free";
}

export async function handleCloudflareAccountRequest(
  request: Request,
  env: {
    DB: D1Binding;
    MASTER_ENCRYPTION_KEY?: string;
    RUNTIME_SETTINGS_ENCRYPTION_KEY?: string;
  },
  authorizeAdmin: () => Promise<number | Response>,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    url.pathname !== COLLECTION_PATH &&
    !url.pathname.startsWith(`${COLLECTION_PATH}/`)
  ) {
    return null;
  }

  const adminId = await authorizeAdmin();
  if (adminId instanceof Response) return adminId;

  const mapper = new D1CloudflareAccountMapper(env.DB);

  // GET /api/admin/services/cloudflare-accounts
  if (request.method === "GET" && url.pathname === COLLECTION_PATH) {
    try {
      const accounts = await mapper.list();
      return adminSuccess({ accounts });
    } catch {
      return apiError(503, "Cloudflare 账号目录尚未初始化，请先应用数据库迁移");
    }
  }

  // POST /api/admin/services/cloudflare-accounts
  if (request.method === "POST" && url.pathname === COLLECTION_PATH) {
    const body: unknown = await request.json().catch(() => null);
    if (!isRecord(body)) return apiError(400, "请求体格式无效");

    const label = cleanString(body.label, 80);
    const accountEmail = cleanString(body.accountEmail, 120);
    const providedAccountId = cleanString(body.accountId, 64);
    const apiToken = cleanString(body.apiToken, 512);
    const planTier = parsePlanTier(body.planTier);

    if (!label) return apiError(400, "请填写账号标签（如 主后端 / 前端）");
    if (!apiToken || apiToken.length < 16) {
      return apiError(400, "请填写有效的 Cloudflare 只读 API Token");
    }

    let identity: { accountId: string; accountName: string };
    try {
      identity = await resolveCloudflareAccountIdentity(apiToken, providedAccountId);
    } catch (err) {
      return apiError(400, err instanceof Error ? err.message : "Cloudflare 账号校验失败");
    }

    const duplicate = await mapper.findByAccountId(identity.accountId).catch(() => null);
    if (duplicate) {
      return apiError(409, `该 Cloudflare 账号（${identity.accountId}）已接入，请直接编辑更新`);
    }

    let encryptedToken: string;
    try {
      encryptedToken = await encryptCloudflareToken(apiToken, env);
    } catch (err) {
      return apiError(503, err instanceof Error ? err.message : "加密密钥未配置");
    }

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    let status: "ready" | "degraded" | "error" = "ready";
    let snapshot = null;
    let lastError: string | null = null;
    let lastSyncedAt: string | null = null;
    try {
      snapshot = await syncCloudflareAccountSnapshot(identity.accountId, apiToken, identity.accountName);
      status = snapshot.warnings.length > 0 ? "degraded" : "ready";
      lastSyncedAt = snapshot.syncedAt;
      lastError = snapshot.warnings.length > 0 ? snapshot.warnings.join("; ") : null;
    } catch (err) {
      status = "error";
      lastError = err instanceof Error ? err.message : "初始同步失败";
    }

    await mapper.create({
      id,
      label,
      accountId: identity.accountId,
      accountName: snapshot?.accountName || identity.accountName,
      accountEmail,
      planTier,
      encryptedToken,
      status,
      lastSyncedAt,
      lastError,
      snapshot,
      now,
      actor: adminId,
    });

    const created = await mapper.findWithSecret(id);
    return adminSuccess({ account: created?.record ?? null });
  }

  // POST /api/admin/services/cloudflare-accounts/{id}/sync
  const syncMatch = url.pathname.match(/^\/api\/admin\/services\/cloudflare-accounts\/([a-zA-Z0-9-]+)\/sync$/);
  if (request.method === "POST" && syncMatch) {
    const id = syncMatch[1];
    const found = await mapper.findWithSecret(id);
    if (!found) return apiError(404, "未找到该 Cloudflare 账号");

    let apiToken: string;
    try {
      apiToken = await decryptCloudflareToken(found.encryptedToken, env);
    } catch {
      return apiError(503, "无法解密该账号的 API Token，请重新录入");
    }

    const now = new Date().toISOString();
    try {
      const snapshot = await syncCloudflareAccountSnapshot(
        found.record.accountId,
        apiToken,
        found.record.accountName,
      );
      const status = snapshot.warnings.length > 0 ? "degraded" : "ready";
      const lastError = snapshot.warnings.length > 0 ? snapshot.warnings.join("; ") : null;
      await mapper.saveSyncResult({
        id,
        accountName: snapshot.accountName,
        status,
        lastSyncedAt: snapshot.syncedAt,
        lastError,
        snapshot,
        now,
      });
      const updated = await mapper.findWithSecret(id);
      return adminSuccess({ account: updated?.record ?? null });
    } catch (err) {
      const message = err instanceof Error ? err.message : "同步 Cloudflare 数据失败";
      await mapper.saveSyncResult({
        id,
        accountName: found.record.accountName,
        status: "error",
        lastSyncedAt: found.record.lastSyncedAt,
        lastError: message,
        snapshot: found.record.snapshot,
        now,
      });
      return apiError(502, message);
    }
  }

  // PUT / DELETE /api/admin/services/cloudflare-accounts/{id}
  const itemMatch = url.pathname.match(/^\/api\/admin\/services\/cloudflare-accounts\/([a-zA-Z0-9-]+)$/);
  if (!itemMatch) return null;
  const id = itemMatch[1];

  if (request.method === "DELETE") {
    const found = await mapper.findWithSecret(id);
    if (!found) return apiError(404, "未找到该 Cloudflare 账号");
    await mapper.remove(id);
    return adminSuccess({ deleted: true, id });
  }

  if (request.method === "PUT") {
    const found = await mapper.findWithSecret(id);
    if (!found) return apiError(404, "未找到该 Cloudflare 账号");
    const body: unknown = await request.json().catch(() => null);
    if (!isRecord(body)) return apiError(400, "请求体格式无效");

    const label = cleanString(body.label, 80) || found.record.label;
    const accountEmail =
      typeof body.accountEmail === "string"
        ? cleanString(body.accountEmail, 120)
        : found.record.accountEmail;
    const planTier = body.planTier ? parsePlanTier(body.planTier) : found.record.planTier;
    const newToken = cleanString(body.apiToken, 512);

    let encryptedToken: string | undefined;
    if (newToken) {
      if (newToken.length < 16) return apiError(400, "新 API Token 格式无效");
      try {
        await resolveCloudflareAccountIdentity(newToken, found.record.accountId);
        encryptedToken = await encryptCloudflareToken(newToken, env);
      } catch (err) {
        return apiError(400, err instanceof Error ? err.message : "新 Token 校验失败");
      }
    }

    const now = new Date().toISOString();
    await mapper.updateMetadata({
      id,
      label,
      accountEmail,
      planTier,
      encryptedToken,
      now,
      actor: adminId,
    });

    if (newToken) {
      try {
        const snapshot = await syncCloudflareAccountSnapshot(
          found.record.accountId,
          newToken,
          found.record.accountName,
        );
        await mapper.saveSyncResult({
          id,
          accountName: snapshot.accountName,
          status: snapshot.warnings.length > 0 ? "degraded" : "ready",
          lastSyncedAt: snapshot.syncedAt,
          lastError: snapshot.warnings.length > 0 ? snapshot.warnings.join("; ") : null,
          snapshot,
          now,
        });
      } catch (err) {
        await mapper.saveSyncResult({
          id,
          accountName: found.record.accountName,
          status: "error",
          lastSyncedAt: found.record.lastSyncedAt,
          lastError: err instanceof Error ? err.message : "同步失败",
          snapshot: found.record.snapshot,
          now,
        });
      }
    }

    const updated = await mapper.findWithSecret(id);
    return adminSuccess({ account: updated?.record ?? null });
  }

  return null;
}
