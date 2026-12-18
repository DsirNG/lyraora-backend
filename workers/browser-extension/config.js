// Change this URL to the local Gateway when developing against Wrangler.
export const API_BASE_URL = "https://api.xiaodongding.dpdns.org";

export const PLATFORM_URLS = {
  csdn: "https://mp.csdn.net/",
  juejin: "https://juejin.cn/editor/drafts/new?v=2",
  wechat_mp: "https://mp.weixin.qq.com/",
  weibo: "https://weibo.com/",
  zhihu: "https://www.zhihu.com/",
  baijiahao: "https://baijiahao.baidu.com/",
  cnblogs: "https://i.cnblogs.com/",
  douyin: "https://creator.douyin.com/",
  xiaohongshu: "https://creator.xiaohongshu.com/",
  toutiao: "https://mp.toutiao.com/",
  "51cto": "https://blog.51cto.com/",
  jianshu: "https://www.jianshu.com/",
  segmentfault: "https://segmentfault.com/",
  oschina: "https://my.oschina.net/",
  bilibili: "https://member.bilibili.com/",
  tencent_dev: "https://cloud.tencent.com/developer",
  aliyun_dev: "https://developer.aliyun.com/",
};

export const PLATFORM_COOKIE_DOMAINS = {
  csdn: ["csdn.net"],
  juejin: ["juejin.cn"],
  wechat_mp: ["mp.weixin.qq.com"],
  weibo: ["weibo.com"],
  zhihu: ["zhihu.com"],
  baijiahao: ["baidu.com"],
  cnblogs: ["cnblogs.com"],
  douyin: ["douyin.com"],
  xiaohongshu: ["xiaohongshu.com"],
  toutiao: ["toutiao.com"],
  "51cto": ["51cto.com"],
  jianshu: ["jianshu.com"],
  segmentfault: ["segmentfault.com"],
  oschina: ["oschina.net"],
  bilibili: ["bilibili.com"],
  tencent_dev: ["cloud.tencent.com", "qq.com"],
  aliyun_dev: ["aliyun.com"],
};

export const SESSION_COOKIE_NAMES = {
  csdn: ["UserToken"],
  juejin: ["sessionid_ss", "sessionid", "sid_tt"],
  wechat_mp: ["slave_user", "slave_sid"],
  weibo: ["SUB"],
  zhihu: ["z_c0"],
  baijiahao: ["BDUSS", "BDUSS_BFESS"],
  cnblogs: [".CNBlogsCookie"],
  douyin: ["sessionid", "sessionid_ss", "sid_guard"],
  xiaohongshu: ["web_session"],
  toutiao: ["sessionid", "sid_tt"],
  "51cto": ["user_id", "sso_uid"],
  jianshu: ["remember_user_token"],
  segmentfault: ["sf_remember", "sf_session"],
  oschina: ["oscid", "oscid_token"],
  bilibili: ["SESSDATA", "DedeUserID"],
  tencent_dev: ["p_skey", "skey"],
  aliyun_dev: ["login_aliyunid_ticket"],
};

export const PLATFORM_EDITOR_URLS = {
  csdn: "https://mp.csdn.net/mp_blog/creation/editor",
  juejin: "https://juejin.cn/editor/drafts/new?v=2",
  wechat_mp: "https://mp.weixin.qq.com/",
  weibo: "https://card.weibo.com/article/v5/editor",
  zhihu: "https://zhuanlan.zhihu.com/write",
  baijiahao: "https://baijiahao.baidu.com/builder/rc/edit?type=news",
  cnblogs: "https://i.cnblogs.com/posts/edit",
  douyin: "https://creator.douyin.com/creator-micro/content/publish-article",
  xiaohongshu: "https://creator.xiaohongshu.com/publish/publish?target=article",
  toutiao: "https://mp.toutiao.com/profile_v4/graphic/publish",
  "51cto": "https://blog.51cto.com/blogger/publish",
  jianshu: "https://www.jianshu.com/writer",
  segmentfault: "https://segmentfault.com/write",
  oschina: "https://my.oschina.net/blog/write",
  bilibili: "https://member.bilibili.com/platform/upload/text/edit",
  tencent_dev: "https://cloud.tencent.com/developer/article/write-new",
  aliyun_dev: "https://developer.aliyun.com/article/new#/",
};

export const CONNECTOR_ORIGINS = new Set([
  "https://lyraora.com",
    "https://www.lyraora.com",
    "https://dinqor.cn",
  "https://www.dinqor.cn",
  "https://xiaod.dpdns.org",
  "http://localhost:5173",
  "http://localhost:3000",
]);

export function isAllowedConnectorOrigin(origin) {
  if (typeof origin !== "string" || !origin) return false;
  if (CONNECTOR_ORIGINS.has(origin)) return true;
  return /^https:\/\/[a-z0-9-]+\.xiaod-5yx\.pages\.dev$/i.test(origin);
}
