import { apiError } from "@dinqor/worker-runtime";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";

/** 云端发布平台：它们的平台级业务密钥由运营方配置，用户授权另算。 */
export const CLOUD_PUBLISHING_PLATFORMS = ["csdn", "juejin", "wechat_mp"] as const;
export type CloudPublishingPlatform = (typeof CLOUD_PUBLISHING_PLATFORMS)[number];

export interface PublishingReadiness {
  enabled: boolean;
  ready: boolean;
  missingKeys: string[];
}

/**
 * 掘金与公众号用用户自己的会话/AppID 发布，平台侧没有必需的签名密钥。
 * CSDN 的 ACCOUNT_API_KEY/ACCOUNT_API_SECRET 是账号查询接口的独立签名对，缺省会回退到
 * 发布用的 API_KEY/WEB_CONSOLE_SECRET，因此不是发布就绪的必需项。
 */
const REQUIRED_KEYS: Record<CloudPublishingPlatform, readonly string[]> = {
  csdn: ["PLATFORM_CSDN_API_KEY", "PLATFORM_CSDN_WEB_CONSOLE_SECRET"],
  juejin: [],
  wechat_mp: [],
};

const ENABLED_KEY: Record<CloudPublishingPlatform, string> = {
  csdn: "PLATFORM_CSDN_PUBLISHING_ENABLED",
  juejin: "PLATFORM_JUEJIN_PUBLISHING_ENABLED",
  wechat_mp: "PLATFORM_WECHAT_MP_PUBLISHING_ENABLED",
};

/** 计算各平台是否允许发布、平台级配置是否齐全。与用户账号授权状态无关。 */
export function publishingReadiness(
  env: PlatformEnvironment,
): Record<CloudPublishingPlatform, PublishingReadiness> {
  const values = env as unknown as Record<string, unknown>;
  return Object.fromEntries(CLOUD_PUBLISHING_PLATFORMS.map((platform) => {
    const enabled = values[ENABLED_KEY[platform]] !== "false";
    const missingKeys = REQUIRED_KEYS[platform].filter((key) => {
      const value = values[key];
      return typeof value !== "string" || value.trim().length === 0;
    });
    return [platform, { enabled, ready: enabled && missingKeys.length === 0, missingKeys }];
  })) as Record<CloudPublishingPlatform, PublishingReadiness>;
}

const PLATFORM_LABEL: Record<CloudPublishingPlatform, string> = {
  csdn: "CSDN", juejin: "掘金", wechat_mp: "微信公众号",
};

/**
 * 发布前的平台级门禁：停用或密钥缺失时直接拒绝，不把请求送到供应商。
 *
 * <p>各平台的同步路径由不同控制器处理，门禁放在这里由调用方统一先执行一次，
 * 避免只给其中一条路径加上检查。</p>
 */
export function publicationReadinessResponse(
  env: PlatformEnvironment,
  platform: CloudPublishingPlatform,
): Response | null {
  const readiness = publishingReadiness(env)[platform];
  if (!readiness.enabled) return apiError(409, `${PLATFORM_LABEL[platform]} 发布已停用`);
  if (!readiness.ready) {
    return apiError(503,
      `${PLATFORM_LABEL[platform]} 平台配置未就绪，缺少：${readiness.missingKeys.join("、")}`,
      { missingKeys: readiness.missingKeys });
  }
  return null;
}
