import { initBoard } from "./board.js";

const PLATFORMS = [
  { id: "csdn", track: "cloud", zh: "CSDN", en: "CSDN", icon: "icons/platforms/csdn.svg" },
  { id: "juejin", track: "cloud", zh: "掘金", en: "Juejin", icon: "icons/platforms/juejin.svg" },
  { id: "wechat_mp", track: "cloud", zh: "微信公众号", en: "WeChat MP", icon: "icons/platforms/wechat.svg" },
  { id: "zhihu", track: "local", zh: "知乎", en: "Zhihu", icon: "icons/platforms/zhihu.svg" },
  { id: "xiaohongshu", track: "local", zh: "小红书", en: "Xiaohongshu", icon: "icons/platforms/xiaohongshu.svg" },
  { id: "douyin", track: "local", zh: "抖音", en: "Douyin", icon: "https://www.douyin.com/favicon.ico" },
  { id: "toutiao", track: "local", zh: "今日头条", en: "Toutiao", icon: "https://www.toutiao.com/favicon.ico" },
  { id: "baijiahao", track: "local", zh: "百家号", en: "Baijiahao", icon: "https://baijiahao.baidu.com/favicon.ico" },
  { id: "weibo", track: "local", zh: "微博", en: "Weibo", icon: "icons/platforms/sinaweibo.svg" },
  { id: "bilibili", track: "local", zh: "哔哩哔哩", en: "Bilibili", icon: "icons/platforms/bilibili.svg" },
  { id: "cnblogs", track: "local", zh: "博客园", en: "Cnblogs", icon: "https://www.cnblogs.com/favicon.ico" },
  { id: "51cto", track: "local", zh: "51CTO", en: "51CTO", icon: "https://www.51cto.com/favicon.ico" },
  { id: "jianshu", track: "local", zh: "简书", en: "Jianshu", icon: "https://www.jianshu.com/favicon.ico" },
  { id: "segmentfault", track: "local", zh: "思否", en: "SegmentFault", icon: "https://segmentfault.com/favicon.ico" },
  { id: "oschina", track: "local", zh: "开源中国", en: "OSChina", icon: "https://www.oschina.net/favicon.ico" },
  { id: "tencent_dev", track: "local", zh: "腾讯云社区", en: "Tencent Cloud", icon: "https://cloud.tencent.com/favicon.ico" },
  { id: "aliyun_dev", track: "local", zh: "阿里云社区", en: "Alibaba Cloud", icon: "icons/platforms/alibabacloud.svg" },
];

const COPY = {
  zh: {
    title: "Lyraora 连接器",
    subtitle: "云端定时 + 本地浏览器免传凭证双轨同步",
    probing: "正在检测当前浏览器登录态…",
    summary: (ready, total) => `当前浏览器已登录 ${ready} / ${total} 个平台`,
    trackMeta: "云端 3 · 本地 14",
    tabAll: (n) => `全部 (${n})`,
    tabReady: (n) => `已登录 (${n})`,
    tabUnauth: (n) => `未登录 (${n})`,
    cloudTag: "云端轨",
    localTag: "本地直发",
    loggedIn: "浏览器已登录",
    notLoggedIn: "当前浏览器未登录",
    btnOpen: "创作台 ↗",
    btnLogin: "去登录",
    emptyReady: "当前浏览器暂未检测到已登录的内容平台",
    emptyUnauth: "全部 17 个平台均已在当前浏览器登录就绪",
    openWorkspace: "打开工作台",
    openArticles: "文章同步",
    openSettings: "账号设置",
    securityFoot: "本地直发复用当前浏览器登录态 · 平台 Cookie 不上传云端",
    nextLang: "EN",
  },
  en: {
    title: "Lyraora Connector",
    subtitle: "Dual-track cloud schedule & local browser sync",
    probing: "Checking local browser sessions…",
    summary: (ready, total) => `${ready} / ${total} platforms signed in locally`,
    trackMeta: "3 Cloud · 14 Local",
    tabAll: (n) => `All (${n})`,
    tabReady: (n) => `Signed in (${n})`,
    tabUnauth: (n) => `Signed out (${n})`,
    cloudTag: "Cloud",
    localTag: "Local direct",
    loggedIn: "Signed in locally",
    notLoggedIn: "Not signed in",
    btnOpen: "Studio ↗",
    btnLogin: "Sign in",
    emptyReady: "No signed-in platforms detected in this browser yet",
    emptyUnauth: "All 17 platforms are signed in on this browser",
    openWorkspace: "Workspace",
    openArticles: "Sync posts",
    openSettings: "Accounts",
    securityFoot: "Local direct delivery reuses browser sessions · cookies stay local",
    nextLang: "中文",
  },
};

const LANG_KEY = "popupLang";
let lang = navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
let activeFilter = "all";
let authMap = {};
let loading = true;

const els = {
  title: document.getElementById("title"),
  version: document.getElementById("version"),
  subtitle: document.getElementById("subtitle"),
  langBtn: document.getElementById("langBtn"),
  refreshBtn: document.getElementById("refreshBtn"),
  statusDot: document.getElementById("statusDot"),
  statusSummary: document.getElementById("statusSummary"),
  trackSummary: document.getElementById("trackSummary"),
  tabAll: document.getElementById("tabAll"),
  tabReady: document.getElementById("tabReady"),
  tabUnauth: document.getElementById("tabUnauth"),
  list: document.getElementById("platformList"),
  openWorkspace: document.getElementById("openWorkspace"),
  openArticles: document.getElementById("openArticles"),
  openSettings: document.getElementById("openSettings"),
  securityFoot: document.getElementById("securityFoot"),
};

const renderBoard = initBoard(() => lang);

function render() {
  renderBoard();
  const c = COPY[lang] || COPY.zh;
  const readyCount = PLATFORMS.filter((p) => authMap[p.id]?.authenticated).length;
  const unauthCount = PLATFORMS.length - readyCount;

  els.title.textContent = c.title;
  els.subtitle.textContent = c.subtitle;
  els.langBtn.textContent = c.nextLang;
  els.trackSummary.textContent = c.trackMeta;
  els.openWorkspace.textContent = c.openWorkspace;
  els.openArticles.textContent = c.openArticles;
  els.openSettings.textContent = c.openSettings;
  els.securityFoot.textContent = c.securityFoot;

  els.refreshBtn.classList.toggle("spinning", loading);
  els.statusDot.classList.toggle("online", !loading && readyCount > 0);
  els.statusSummary.textContent = loading ? c.probing : c.summary(readyCount, PLATFORMS.length);

  els.tabAll.textContent = c.tabAll(PLATFORMS.length);
  els.tabReady.textContent = c.tabReady(readyCount);
  els.tabUnauth.textContent = c.tabUnauth(unauthCount);

  for (const btn of [els.tabAll, els.tabReady, els.tabUnauth]) {
    btn.classList.toggle("active", btn.dataset.filter === activeFilter);
  }

  const visible = PLATFORMS.filter((p) => {
    const authed = Boolean(authMap[p.id]?.authenticated);
    if (activeFilter === "ready") return authed;
    if (activeFilter === "unauth") return !authed;
    return true;
  });

  els.list.replaceChildren();
  if (!loading && visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = activeFilter === "ready" ? c.emptyReady : c.emptyUnauth;
    els.list.appendChild(empty);
    return;
  }

  for (const p of visible) {
    const state = authMap[p.id];
    const authed = Boolean(state?.authenticated);
    const displayName = lang === "zh" ? p.zh : p.en;

    const row = document.createElement("div");
    row.className = "platform-item";

    const iconWrap = document.createElement("div");
    iconWrap.className = "plat-icon-wrap";
    const img = document.createElement("img");
    img.className = "plat-icon";
    img.src = p.icon;
    img.alt = "";
    img.onerror = () => {
      img.remove();
      const fb = document.createElement("span");
      fb.className = "plat-fallback";
      fb.textContent = displayName.slice(0, 1);
      iconWrap.appendChild(fb);
    };
    iconWrap.appendChild(img);

    const info = document.createElement("div");
    info.className = "plat-info";

    const titleRow = document.createElement("div");
    titleRow.className = "plat-title-row";
    const nameEl = document.createElement("span");
    nameEl.className = "plat-name";
    nameEl.textContent = displayName;
    const tagEl = document.createElement("span");
    tagEl.className = "track-tag";
    tagEl.textContent = p.track === "cloud" ? c.cloudTag : c.localTag;
    titleRow.append(nameEl, tagEl);

    const sub = document.createElement("div");
    sub.className = `plat-sub${authed ? " authed" : ""}`;
    sub.textContent = authed
      ? (state?.nickname ? `● ${state.nickname}` : `● ${c.loggedIn}`)
      : (loading ? "…" : c.notLoggedIn);

    info.append(titleRow, sub);

    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    actionBtn.className = `plat-action ${authed ? "open" : "login"}`;
    actionBtn.textContent = authed ? c.btnOpen : c.btnLogin;
    actionBtn.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "OPEN_LOCAL_LOGIN", platform: p.id }, () => {
        window.close();
      });
    });

    row.append(iconWrap, info, actionBtn);
    els.list.appendChild(row);
  }
}

async function refreshStatuses(forceRefresh = false) {
  loading = true;
  render();
  try {
    const reply = await chrome.runtime.sendMessage({
      type: "CHECK_LOCAL_AUTH",
      platforms: PLATFORMS.map((p) => p.id),
      forceRefresh,
    });
    if (reply?.ok && reply.platforms) {
      authMap = reply.platforms;
    }
  } catch {
    // Keep existing map on error.
  } finally {
    loading = false;
    render();
  }
}

async function openOrFocusDinqorUrl(targetPath) {
  const targetUrl = `https://www.lyraora.com${targetPath}`;
  try {
    const tabs = await chrome.tabs.query({ url: ["https://lyraora.com/*", "https://www.lyraora.com/*", "https://dinqor.cn/*", "https://www.dinqor.cn/*"] });
    const existing = tabs.find((t) => Number.isInteger(t.id));
    if (existing) {
      await chrome.tabs.update(existing.id, { url: targetUrl, active: true });
      if (Number.isInteger(existing.windowId)) {
        await chrome.windows.update(existing.windowId, { focused: true });
      }
      window.close();
      return;
    }
  } catch {
    // Fallback to creating a new tab.
  }
  await chrome.tabs.create({ url: targetUrl, active: true });
  window.close();
}

document.getElementById("tabs").addEventListener("click", (event) => {
  const btn = event.target.closest("[data-filter]");
  if (!btn) return;
  activeFilter = btn.dataset.filter;
  render();
});

els.refreshBtn.addEventListener("click", () => {
  if (!loading) void refreshStatuses(true);
});

els.langBtn.addEventListener("click", () => {
  lang = lang === "zh" ? "en" : "zh";
  chrome.storage.local.set({ [LANG_KEY]: lang }).catch(() => {});
  render();
});

els.openWorkspace.addEventListener("click", () => void openOrFocusDinqorUrl("/app"));
els.openArticles.addEventListener("click", () => void openOrFocusDinqorUrl("/app?view=articles"));
els.openSettings.addEventListener("click", () => void openOrFocusDinqorUrl("/profile"));

(async () => {
  try {
    const manifest = chrome.runtime.getManifest();
    if (manifest?.version) els.version.textContent = `v${manifest.version}`;
    const stored = await chrome.storage.local.get(LANG_KEY);
    if (stored?.[LANG_KEY] === "zh" || stored?.[LANG_KEY] === "en") {
      lang = stored[LANG_KEY];
    }
  } catch {
    // Use detected browser language.
  }
  render();
  await refreshStatuses(false);
})();
