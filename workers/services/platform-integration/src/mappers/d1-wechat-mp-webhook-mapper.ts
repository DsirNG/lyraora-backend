import type { D1Binding } from "@dinqor/worker-runtime";
import type { WechatMpWebhookBinding, WechatMpWebhookBindingRepository } from "../interfaces/wechat-mp-port.js";
import { PlatformCredentialError } from "../services/platform-credential-service.js";

export class D1WechatMpWebhookMapper implements WechatMpWebhookBindingRepository {
  constructor(private readonly db: D1Binding) {}

  async findByAppId(appId: string): Promise<WechatMpWebhookBinding | null> {
    try {
      const row = await this.db.prepare(`
        SELECT app_id AS appId, user_id AS userId, integration_mode AS integrationMode
          FROM wechat_mp_webhook_binding
         WHERE app_id = ?
      `).bind(appId).first<WechatMpWebhookBinding>();
      return row ?? null;
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message)) return null;
      throw error;
    }
  }

  async findByUser(userId: number): Promise<WechatMpWebhookBinding | null> {
    try {
      const row = await this.db.prepare(`
        SELECT app_id AS appId, user_id AS userId, integration_mode AS integrationMode
          FROM wechat_mp_webhook_binding
         WHERE user_id = ?
         ORDER BY updated_at DESC
         LIMIT 1
      `).bind(userId).first<WechatMpWebhookBinding>();
      return row ?? null;
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message)) return null;
      throw error;
    }
  }

  async save(binding: WechatMpWebhookBinding): Promise<void> {
    try {
      const existing = await this.db.prepare(
        "SELECT user_id AS userId FROM wechat_mp_webhook_binding WHERE app_id = ?",
      ).bind(binding.appId).first<{ userId: number }>();
      if (existing && existing.userId !== binding.userId) {
        throw new PlatformCredentialError(409, "该微信公众号 AppID 已被其他账号绑定");
      }
      await this.db.prepare("DELETE FROM wechat_mp_webhook_binding WHERE user_id = ? AND app_id <> ?")
        .bind(binding.userId, binding.appId).run();
      const result = await this.db.prepare(`
        INSERT INTO wechat_mp_webhook_binding (app_id, user_id, integration_mode, updated_at)
        VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ON CONFLICT(app_id) DO UPDATE SET
          integration_mode = excluded.integration_mode,
          updated_at = excluded.updated_at
         WHERE wechat_mp_webhook_binding.user_id = excluded.user_id
      `).bind(binding.appId, binding.userId, binding.integrationMode).run();
      if (!result.success) throw new Error("Failed to save WeChat MP webhook binding");
    } catch (error) {
      if (error instanceof PlatformCredentialError) throw error;
      if (error instanceof Error && /no such table/i.test(error.message)) return;
      throw error;
    }
  }

  async deleteByUser(userId: number): Promise<void> {
    try {
      await this.db.prepare("DELETE FROM wechat_mp_webhook_binding WHERE user_id = ?").bind(userId).run();
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message)) return;
      throw error;
    }
  }
}
