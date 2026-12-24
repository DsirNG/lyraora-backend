import type { ObjectStorageEnvironment } from "@dinqor/worker-runtime/object-storage";
import type { D1Binding, ServiceEnvironment, WorkerServiceBinding } from "@dinqor/worker-runtime";

export interface ContentEnvironment extends ServiceEnvironment , ObjectStorageEnvironment {
  DB: D1Binding;
  CONTENT_OSS_PUBLIC_BASE_URL?: string;
  CONTENT_MEDIA_PUBLIC_BASE_URL?: string;
  CONTENT_OSS_OBJECT_PREFIX?: string;
  CONTENT_MEDIA_OSS_OBJECT_PREFIX?: string;
  ALIYUN_OSS_ENDPOINT?: string;
  ALIYUN_OSS_BUCKET?: string;
  ALIYUN_OSS_LEGACY_BUCKET?: string;
  ALIYUN_OSS_REGION?: string;
  ALIYUN_OSS_ACCESS_KEY_ID?: string;
  ALIYUN_OSS_ACCESS_KEY_SECRET?: string;
  PLATFORM_INTEGRATION_SERVICE_URL?: string;
  PLATFORM_INTEGRATION_SERVICE_TOKEN?: string;
  PLATFORM_INTEGRATION_SERVICE?: WorkerServiceBinding;
  MAIL_FROM?: string;
  EMAIL_REMINDER_MINIMUM_LEAD_SECONDS?: string;
  EMAIL_REMINDER_DISPLAY_ZONE?: string;
  CORE_SERVICE_URL?: string;
  CORE_SERVICE_TOKEN?: string;
  CORE_SERVICE?: WorkerServiceBinding;
  /** 今日爆款选题开关：仅 "true" 时启用，默认关闭（见 hot-topics-source-mapper 的来源风险说明）。 */
  HOT_TOPICS_ENABLED?: string;
  TOPIC_AI?: import("./topic-research.js").TopicAI;
  HOT_TOPICS_PEER_FEED_URL?: string;
  HOT_TOPICS_X_BEARER?: string;
  HOT_TOPICS_X_WOEID?: string;
  HOT_TOPICS_YOUTUBE_KEY?: string;
  HOT_TOPICS_YOUTUBE_REGION?: string;
  /** 小红书/抖音/微博聚合源覆盖地址；缺省用第三方聚合 JSON（非商用授权）。 */
  HOT_TOPICS_AGGREGATOR_URL?: string;
  /** 是否向微信小程序开放公开文章列表及分类标签；设为 "false" 时小程序端返回空列表，不影响网页端。 */
  CONTENT_MINIAPP_ARTICLES_ENABLED?: string;
}
