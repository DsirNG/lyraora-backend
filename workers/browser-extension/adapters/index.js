import {
  syncBaijiahao,
  syncBilibili,
  syncJianshu,
  syncToutiao,
  syncWeibo,
  syncZhihu,
} from "./htmlPlatforms.js";
import {
  sync51Cto,
  syncAliyunDev,
  syncCnblogs,
  syncOschina,
  syncSegmentFault,
  syncTencentDev,
} from "./markdownPlatforms.js";
import { syncDouyin, syncXiaohongshu } from "./studioPlatforms.js";

export const LOCAL_PLATFORM_ADAPTERS = {
  zhihu: syncZhihu,
  weibo: syncWeibo,
  jianshu: syncJianshu,
  baijiahao: syncBaijiahao,
  toutiao: syncToutiao,
  bilibili: syncBilibili,
  cnblogs: syncCnblogs,
  "51cto": sync51Cto,
  segmentfault: syncSegmentFault,
  oschina: syncOschina,
  tencent_dev: syncTencentDev,
  aliyun_dev: syncAliyunDev,
  douyin: syncDouyin,
  xiaohongshu: syncXiaohongshu,
};

export async function runLocalPlatformAdapter(platform, article, options = {}) {
  const adapter = LOCAL_PLATFORM_ADAPTERS[platform];
  if (!adapter) {
    return { ok: false, errorCode: "ADAPTER_NOT_SUPPORTED", message: `未找到平台适配器: ${platform}` };
  }
  try {
    return await adapter(article, options);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || "同步失败");
    if (msg === "LOCAL_SYNC_CANCELLED" || msg.includes("LOCAL_SYNC_CANCELLED") || options?.signal?.aborted) {
      return { ok: false, errorCode: "LOCAL_SYNC_CANCELLED", message: "已取消同步" };
    }
    if (msg === "LOCAL_SESSION_MISSING" || msg.includes("LOCAL_SESSION_MISSING")) {
      return { ok: false, errorCode: "LOCAL_SESSION_MISSING", message: "当前浏览器未登录该平台" };
    }
    return { ok: false, errorCode: "LOCAL_SYNC_FAILED", message: msg };
  }
}
