import {
  API_BASE_URL,
  isAllowedConnectorOrigin,
  PLATFORM_COOKIE_DOMAINS,
  PLATFORM_EDITOR_URLS,
  PLATFORM_URLS,
  SESSION_COOKIE_NAMES,
} from "./config.js";
import { getToutiaoIdentity } from "./adapters/htmlPlatforms.js";
import { runLocalPlatformAdapter } from "./adapters/index.js";

const TASKS_KEY = "authorizationTasks";
const LOCAL_AUTH_CACHE_KEY = "localPlatformAuthCache";
const LOCAL_AUTH_TTL_MS = 3 * 60_000;
const inFlightTasks = new Set();
const activeLocalSyncs = new Map();
const SUPPORTED_PLATFORMS = Object.keys(PLATFORM_URLS);
let dynamicRuleCounter = 9000;

function cancelLocalSyncTask(requestId) {
  const controller = activeLocalSyncs.get(requestId);
  if (controller) {
    activeLocalSyncs.delete(requestId);
    controller.abort();
    return true;
  }
  return false;
}

function isTrustedExtensionOrConnectorSender(sender) {
  const pageUrl = sender?.url ? new URL(sender.url) : null;
  if (!pageUrl) return false;
  if (pageUrl.protocol === "chrome-extension:" && sender?.id === chrome.runtime?.id) {
    return true;
  }
  return isAllowedConnectorOrigin(pageUrl.origin);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "PING") {
    sendResponse({
      available: true,
      version: chrome.runtime.getManifest().version,
      localSyncSupported: true,
      tavilyConsoleSupported: true,
    });
    return false;
  }
  if (message?.type === "TAVILY_AUTHORIZE_CONSOLE") {
    if (!isTrustedExtensionOrConnectorSender(sender)) {
      sendResponse({ ok: false, loggedIn: false, errorCode: "FORBIDDEN_ORIGIN" });
      return false;
    }
    authorizeTavilyConsoleSession(message.openLoginIfMissing !== false)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, loggedIn: false, errorCode: "TAVILY_AUTH_FAILED" }));
    return true;
  }
  if (message?.type === "READ_WECHAT_PROFILE") {
    const pageUrl = sender.url ? new URL(sender.url) : null;
    if (!pageUrl || !isAllowedConnectorOrigin(pageUrl.origin) || !Number.isInteger(sender.tab?.id)) {
      sendResponse({ ok: false, errorCode: "PROFILE_READ_NOT_ALLOWED" });
      return false;
    }
    readWechatProfileFromAccountTab()
      .then((profile) => sendResponse(profile
        ? { ok: true, profile }
        : { ok: false, errorCode: "WECHAT_PROFILE_NOT_FOUND" }))
      .catch(() => sendResponse({ ok: false, errorCode: "WECHAT_PROFILE_NOT_FOUND" }));
    return true;
  }
  if (message?.type === "CHECK_LOCAL_AUTH") {
    if (!isTrustedExtensionOrConnectorSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const targets = Array.isArray(message.platforms)
      ? message.platforms.filter((id) => SUPPORTED_PLATFORMS.includes(id))
      : SUPPORTED_PLATFORMS;
    checkLocalPlatformsAuth(targets, message.forceRefresh === true)
      .then((platforms) => sendResponse({ ok: true, platforms }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "OPEN_LOCAL_LOGIN") {
    if (!isTrustedExtensionOrConnectorSender(sender)
      || !SUPPORTED_PLATFORMS.includes(message.platform)) {
      sendResponse({ ok: false });
      return false;
    }
    const targetUrl = PLATFORM_EDITOR_URLS[message.platform] || PLATFORM_URLS[message.platform];
    chrome.tabs.create({ url: targetUrl, active: true })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "CANCEL_LOCAL_SYNC") {
    const pageUrl = sender.url ? new URL(sender.url) : null;
    if (pageUrl && isAllowedConnectorOrigin(pageUrl.origin) && typeof message.requestId === "string") {
      cancelLocalSyncTask(message.requestId);
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "LOCAL_SYNC_ARTICLE") {
    const pageUrl = sender.url ? new URL(sender.url) : null;
    if (!pageUrl || !isAllowedConnectorOrigin(pageUrl.origin)
      || !SUPPORTED_PLATFORMS.includes(message.platform)
      || !message.article || typeof message.article !== "object") {
      sendResponse({ ok: false, errorCode: "INVALID_SYNC_REQUEST" });
      return false;
    }
    const senderTabId = sender.tab?.id;
    const requestId = typeof message.requestId === "string" ? message.requestId : null;
    const controller = new AbortController();
    if (requestId) activeLocalSyncs.set(requestId, controller);
    const taskPromise = syncArticleLocally(message.platform, message.article, message.mode, {
      senderTabId,
      requestId,
      format: message.format,
      signal: controller.signal,
    }).catch((err) => ({
      ok: false,
      errorCode: controller.signal.aborted ? "LOCAL_SYNC_CANCELLED" : "LOCAL_SYNC_FAILED",
      message: controller.signal.aborted
        ? "已取消同步"
        : (err instanceof Error ? err.message : String(err || "LOCAL_SYNC_FAILED")),
    })).finally(() => {
      if (requestId && activeLocalSyncs.get(requestId) === controller) {
        activeLocalSyncs.delete(requestId);
      }
    });

    if (Number.isInteger(senderTabId) && requestId) {
      sendResponse({ ok: true, accepted: true });
      taskPromise.then((result) => {
        try {
          const p = chrome.tabs.sendMessage(senderTabId, {
            type: "LOCAL_SYNC_RESULT",
            requestId,
            platform: message.platform,
            ...result,
          });
          if (p && typeof p.catch === "function") p.catch(() => {});
        } catch {
          // Sender tab may have closed.
        }
      });
      return false;
    }

    taskPromise.then((result) => sendResponse(result));
    return true;
  }
  if (message?.type === "CANCEL") {
    const pageUrl = sender.url ? new URL(sender.url) : null;
    if (pageUrl && isAllowedConnectorOrigin(pageUrl.origin) && /^[0-9a-f-]{36}$/i.test(message.taskId)) {
      readTasks().then((tasks) => {
        const task = tasks.find((entry) => entry.taskId === message.taskId);
        if (task) return removeTask(task, true);
      });
    }
    return false;
  }
  if (message?.type !== "START") return false;

  const pageUrl = sender.url ? new URL(sender.url) : null;
  if (!pageUrl || !isAllowedConnectorOrigin(pageUrl.origin)
    || !Number.isInteger(sender.tab?.id)
    || !SUPPORTED_PLATFORMS.includes(message.platform)
    || !/^[0-9a-f-]{36}$/i.test(message.taskId)
    || !/^[A-Za-z0-9_-]{43}$/.test(message.transferToken)) {
    sendResponse({ ok: false });
    return false;
  }

  beginAuthorization(message, sender.tab.id).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
  return true;
});

chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (removed) return;
  const platform = platformForCookie(cookie);
  if (platform && SESSION_COOKIE_NAMES[platform].includes(cookie.name)) {
    void checkPlatformTasks(platform);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "authorization-check") void checkPlatformTasks();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "complete") return;
  void readTasks().then((tasks) => {
    const task = tasks.find((entry) => entry.tabId === tabId);
    if (task) return checkPlatformTasks(task.platform);
  }).catch(() => {});
});

async function beginAuthorization(task, connectorTabId) {
  const active = await readTasks();
  const previous = active.filter((entry) => entry.platform === task.platform);
  for (const entry of previous) await removeTask(entry, true);

  const tab = await chrome.tabs.create({ url: PLATFORM_URLS[task.platform], active: true });
  const authorizationTask = {
    ...task,
    tabId: tab.id,
    connectorTabId,
    expiresAt: Date.now() + 5 * 60_000,
  };
  active.push(authorizationTask);
  await chrome.storage.local.set({ [TASKS_KEY]: active });
  chrome.alarms.create("authorization-check", { periodInMinutes: 0.5 });
  notifyConnector(authorizationTask, "WAITING_FOR_SESSION");
  void checkPlatformTasks(task.platform).catch(() => {});
}

async function checkPlatformTasks(platformFilter) {
  const tasks = await readTasks();
  for (const task of tasks) {
    if (platformFilter && task.platform !== platformFilter) continue;
    if (inFlightTasks.has(task.taskId)) continue;
    if (task.expiresAt <= Date.now()) {
      notifyConnector(task, "FAILED", "TASK_EXPIRED");
      await removeTask(task, true);
      continue;
    }
    inFlightTasks.add(task.taskId);
    try {
      const platformOrigin = new URL(PLATFORM_URLS[task.platform]).origin;
      // Chromium checks non-Secure cookies against an HTTP origin even on HTTPS pages.
      // A domain query silently omits them when only HTTPS access is granted.
      const origins = task.platform === "csdn"
        ? ["https://*.csdn.net/*", "http://*.csdn.net/*"]
        : [`${platformOrigin}/*`];
      const hasPlatformPermission = await chrome.permissions.contains({ origins });
      if (!hasPlatformPermission) {
        logAuthorization(task.platform, "permission-check", "SITE_PERMISSION_REQUIRED");
        notifyConnector(task, "FAILED", "SITE_PERMISSION_REQUIRED");
        await removeTask(task, false);
        continue;
      }

      // CSDN identity cookies may belong to a different subdomain from the publishing cookies.
      // Query the whole authorized domain in the platform tab's cookie store.
      const csdnSession = task.platform === "csdn"
        ? await getCsdnCookies(await getCookieContext(task.tabId))
        : null;
      const cookies = csdnSession?.cookies
        ?? await chrome.cookies.getAll({ url: PLATFORM_URLS[task.platform] });
      const values = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
      const hasSession = SESSION_COOKIE_NAMES[task.platform].some((name) => Boolean(values.get(name)));
      if (!hasSession) {
        const errorCode = task.platform === "csdn" ? "SESSION_COOKIE_MISSING" : null;
        const diagnostic = {
          sitePermissionGranted: true,
          sessionCookieFound: false,
          cookieCount: cookies.length,
        };
        if (csdnSession) {
          diagnostic.cookieScopes = {
            ...csdnSession.queryCounts,
            cookieStoreMatched: csdnSession.cookieStoreMatched,
            partitionKeyAvailable: csdnSession.partitionKeyAvailable,
          };
        }
        logAuthorization(task.platform, "cookie-check", errorCode ?? "SESSION_COOKIE_MISSING", {
          ...diagnostic,
          cookieScopes: csdnSession ? {
            ...csdnSession.queryCounts,
            cookieStoreMatched: csdnSession.cookieStoreMatched,
            partitionKeyAvailable: csdnSession.partitionKeyAvailable,
          } : undefined,
        });
        notifyConnector(task, "WAITING_FOR_SESSION", errorCode, diagnostic);
        continue;
      }
      logAuthorization(task.platform, "cookie-check", "SESSION_COOKIE_FOUND", {
        sitePermissionGranted: true,
        sessionCookieFound: true,
        cookieCount: cookies.length,
        cookieScopes: csdnSession ? {
          ...csdnSession.queryCounts,
          cookieStoreMatched: csdnSession.cookieStoreMatched,
          partitionKeyAvailable: csdnSession.partitionKeyAvailable,
        } : undefined,
      });

      const cookie = cookies
        .filter((entry) => entry.name && !/[\r\n;=]/.test(entry.name) && !/[\r\n;]/.test(entry.value))
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((entry) => `${entry.name}=${entry.value}`)
        .join("; ");
      const accountName = task.platform === "csdn"
        ? csdnSession.accountName || values.get("UserName") || null
        : null;
      const credential = task.platform === "csdn"
        ? { cookie, username: accountName || "" }
        : task.platform === "juejin"
          ? {
          cookie,
          csrfToken: values.get("passport_csrf_token") || "",
          uuid: values.get("uuid") || "",
          sessionKey: values.get("sessionid_ss") || values.get("sessionid") || values.get("sid_tt") || "",
        }
          : { cookie };

      const accountProfile = task.platform === "wechat_mp"
        ? await readWechatProfileFromAccountTab()
        : null;
      const profileAccountName = accountProfile?.nickname || accountName;

      notifyConnector(task, "SUBMITTING", null, { sessionCookieFound: true, cookieCount: cookies.length });
      let response;
      try {
        response = await fetch(
          `${API_BASE_URL}/api/publishing/${task.platform}/authorization/extension/${task.taskId}/complete`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${task.transferToken}`,
            },
            body: JSON.stringify({ credential, accountName: profileAccountName, accountProfile }),
            cache: "no-store",
          },
        );
      } catch {
        logAuthorization(task.platform, "complete", "NETWORK_ERROR");
        notifyConnector(task, "RETRYING", "NETWORK_ERROR");
        continue;
      }

      if (response.ok) {
        const result = await readCompletionResult(response);
        logAuthorization(task.platform, "complete", "COMPLETED", {
          httpStatus: response.status,
          responseCode: result.code,
        });
        notifyConnector(task, "COMPLETED", null, {
          httpStatus: response.status,
          responseCode: result.code,
          sessionCookieFound: true,
          cookieCount: cookies.length,
        });
        await removeTask(task, true);
        await returnToConnector(task);
      } else if (response.status === 400) {
        const result = await readCompletionResult(response);
        logAuthorization(task.platform, "complete", "SESSION_NOT_RECOGNIZED", {
          httpStatus: response.status,
          responseCode: result.code,
        });
        notifyConnector(task, "FAILED", "SESSION_NOT_RECOGNIZED", {
          httpStatus: response.status,
          responseCode: result.code,
          sessionCookieFound: true,
          cookieCount: cookies.length,
        });
        await removeTask(task, false);
      } else if ([401, 409, 410].includes(response.status)) {
        const result = await readCompletionResult(response);
        const errorCode = response.status === 401 ? "HANDOFF_INVALID"
          : response.status === 409 ? "TASK_CONFLICT" : "TASK_EXPIRED";
        logAuthorization(task.platform, "complete", errorCode, {
          httpStatus: response.status,
          responseCode: result.code,
        });
        notifyConnector(task, "FAILED", errorCode, {
          httpStatus: response.status,
          responseCode: result.code,
          sessionCookieFound: true,
          cookieCount: cookies.length,
        });
        await removeTask(task, true);
      } else if (response.status >= 500 || response.status === 429) {
        const result = await readCompletionResult(response);
        logAuthorization(task.platform, "complete", "SERVICE_UNAVAILABLE", {
          httpStatus: response.status,
          responseCode: result.code,
        });
        notifyConnector(task, "RETRYING", "SERVICE_UNAVAILABLE", {
          httpStatus: response.status,
          responseCode: result.code,
          sessionCookieFound: true,
          cookieCount: cookies.length,
        });
      } else {
        const result = await readCompletionResult(response);
        logAuthorization(task.platform, "complete", "SUBMISSION_FAILED", {
          httpStatus: response.status,
          responseCode: result.code,
        });
        notifyConnector(task, "FAILED", "SUBMISSION_FAILED", {
          httpStatus: response.status,
          responseCode: result.code,
          sessionCookieFound: true,
          cookieCount: cookies.length,
        });
        await removeTask(task, false);
      }
    } catch {
      logAuthorization(task.platform, "cookie-check", "COOKIE_ACCESS_FAILED");
      notifyConnector(task, "FAILED", "COOKIE_ACCESS_FAILED");
      await removeTask(task, false);
    } finally {
      inFlightTasks.delete(task.taskId);
    }
  }
}

function notifyConnector(task, state, errorCode, diagnostic) {
  if (!Number.isInteger(task.connectorTabId)) return;
  const message = { type: "AUTHORIZATION_PROGRESS", taskId: task.taskId, state };
  if (errorCode) message.errorCode = errorCode;
  if (diagnostic) message.diagnostic = diagnostic;
  try {
    const pending = chrome.tabs.sendMessage(task.connectorTabId, message);
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch {
    // The Lyraora tab may have been closed; never log credentials or handoff tokens.
  }
}

async function readWechatProfile(tabId) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const profile = await chrome.tabs.sendMessage(tabId, { type: "READ_WECHAT_ACCOUNT_PROFILE" }, { frameId: 0 });
      if (!profile || typeof profile !== "object") return null;
      const nickname = typeof profile.nickname === "string" ? profile.nickname.trim().slice(0, 200) : "";
      let avatarUrl = null;
      if (typeof profile.avatarUrl === "string") {
        try {
          const url = new URL(profile.avatarUrl);
          if (url.protocol === "https:" && ["wx.qlogo.cn", "thirdwx.qlogo.cn", "mmbiz.qpic.cn"].includes(url.hostname)) {
            avatarUrl = url.href;
          }
        } catch { /* An optional avatar must not invalidate a successful binding. */ }
      }
      return nickname ? { nickname, avatarUrl } : null;
    } catch {
      if (attempt === 3) return null;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  return null;
}

async function readWechatProfileFromAccountTab() {
  const tabs = await chrome.tabs.query({ url: "https://mp.weixin.qq.com/*" });
  const candidates = tabs.filter((entry) => Number.isInteger(entry.id))
    .sort((left, right) => Number(right.active === true) - Number(left.active === true)
      || (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0));
  const existingProfiles = await Promise.all(candidates.slice(0, 4).map((entry) => readWechatProfile(entry.id)));
  const existingProfile = existingProfiles.find(Boolean);
  if (existingProfile) return existingProfile;

  let tab;
  let createdTabId = null;
  tab = await chrome.tabs.create({ url: PLATFORM_URLS.wechat_mp, active: false });
  createdTabId = tab.id;
  try {
    if (!Number.isInteger(tab.id)) return null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      let currentTab;
      try { currentTab = await chrome.tabs.get(tab.id); } catch { return null; }
      if (currentTab.status === "complete") break;
      if (attempt === 29) return null;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const profile = await readWechatProfile(tab.id);
      if (profile) return profile;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  } finally {
    if (Number.isInteger(createdTabId)) {
      try { await chrome.tabs.remove(createdTabId); } catch { /* The account tab may already be closed. */ }
    }
  }
}

function logAuthorization(platform, phase, result, diagnostic = {}) {
  // Keep browser-console diagnostics useful without ever exposing cookie values or handoff tokens.
  console.info("[Lyraora Connector] authorization", { platform, phase, result, ...diagnostic });
}

async function readCompletionResult(response) {
  try {
    const body = await response.clone().json();
    return { code: Number.isInteger(body?.code) ? body.code : null };
  } catch {
    return { code: null };
  }
}

async function returnToConnector(task) {
  if (!Number.isInteger(task.connectorTabId)) return;
  try {
    // Closing a tab alone lets the browser choose an unrelated neighboring tab.
    const tab = await chrome.tabs.update(task.connectorTabId, { active: true });
    if (Number.isInteger(tab.windowId)) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
  } catch {
    // A closed originating tab/window must not turn a completed binding into failure.
  }
}

async function removeTask(task, closeTab) {
  const remaining = (await readTasks()).filter((entry) => entry.taskId !== task.taskId);
  await chrome.storage.local.set({ [TASKS_KEY]: remaining });
  if (closeTab && Number.isInteger(task.tabId)) {
    try { await chrome.tabs.remove(task.tabId); } catch { /* tab may already be closed */ }
  }
  if (remaining.length === 0) await chrome.alarms.clear("authorization-check");
}

async function readTasks() {
  const stored = await chrome.storage.local.get(TASKS_KEY);
  return Array.isArray(stored[TASKS_KEY]) ? stored[TASKS_KEY] : [];
}

async function getCookieContext(tabId) {
  let storeId = null;
  try {
    if (Number.isInteger(tabId)) {
      const stores = await chrome.cookies.getAllCookieStores();
      storeId = stores.find((store) => store.tabIds.includes(tabId))?.id ?? null;
    }
  } catch {
    // Fall back to the default store when the browser cannot identify this tab's store.
  }

  let partitionKey = null;
  try {
    if (Number.isInteger(tabId) && typeof chrome.cookies.getPartitionKey === "function") {
      const details = await chrome.cookies.getPartitionKey({ tabId });
      partitionKey = details?.partitionKey ?? null;
    }
  } catch {
    // Older browsers and tabs without a partition key use unpartitioned cookies.
  }

  return { storeId, partitionKey };
}

async function getCsdnCookies({ storeId, partitionKey } = {}) {
  const query = (filters, partitioned = false) => chrome.cookies.getAll({
    ...filters,
    ...(storeId ? { storeId } : {}),
    ...(partitioned && partitionKey ? { partitionKey } : {}),
  });
  const domainCookies = await query({ domain: "csdn.net" });
  let partitionedCookies = [];
  if (partitionKey) {
    partitionedCookies = await query({ domain: "csdn.net" }, true).catch(() => []);
  }
  const csdnCookies = new Map();
  for (const cookie of [...domainCookies, ...partitionedCookies]) {
    const identity = [cookie.storeId, cookie.domain, cookie.path, cookie.name].join("\u0000");
    csdnCookies.set(identity, cookie);
  }
  const cookies = [...csdnCookies.values()];
  const partitionedTokenCount = new Set(partitionedCookies
    .filter((cookie) => cookie.name === "UserToken" && cookie.value)
    .map((cookie) => [cookie.storeId, cookie.domain, cookie.path, cookie.name].join("\u0000"))).size;
  const identityHints = new Set(cookies
    .filter((cookie) => ["UserName", "AU", "UserNick"].includes(cookie.name) && cookie.value)
    .map((cookie) => cookie.name)).size;
  const accountName = cookies.find((cookie) => cookie.name === "UserName" && cookie.value)?.value ?? null;
  return {
    cookies,
    accountName,
    queryCounts: {
      domain: domainCookies.length,
      userToken: domainCookies.filter((cookie) => cookie.name === "UserToken" && cookie.value).length,
      username: cookies.filter((cookie) => cookie.name === "UserName" && cookie.value).length,
      partitioned: partitionedCookies.length,
      partitionedToken: partitionedTokenCount,
      identityHints,
    },
    cookieStoreMatched: Boolean(storeId),
    partitionKeyAvailable: Boolean(partitionKey),
  };
}

function platformForCookie(cookie) {
  const domain = cookie.domain.replace(/^\./, "");
  for (const [platform, domains] of Object.entries(PLATFORM_COOKIE_DOMAINS)) {
    if (domains.some((allowed) => domain === allowed || domain.endsWith(`.${allowed}`))) return platform;
  }
  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, credentials: "include", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function withOriginHeaders(urlFilter, originUrl, fn) {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) return fn();
  const ruleId = dynamicRuleCounter++;
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      addRules: [{
        id: ruleId,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "Origin", operation: "set", value: originUrl },
            { header: "Referer", operation: "set", value: `${originUrl}/` },
          ],
        },
        condition: {
          urlFilter,
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: ["xmlhttprequest"],
        },
      }],
    });
    return await fn();
  } finally {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [ruleId] }).catch(() => {});
  }
}

async function getPlatformCookiesMap(platform) {
  const domains = PLATFORM_COOKIE_DOMAINS[platform] || [];
  const results = await Promise.all(
    domains.map((domain) => chrome.cookies.getAll({ domain }).catch(() => [])),
  );
  const urlCookies = await chrome.cookies.getAll({ url: PLATFORM_URLS[platform] }).catch(() => []);
  const map = new Map();
  for (const cookie of [...results.flat(), ...urlCookies]) {
    if (cookie?.name && cookie.value) map.set(cookie.name, cookie.value);
  }
  return map;
}

async function probeLocalPlatformIdentity(platform, cookieMap) {
  try {
    if (platform === "zhihu") {
      const res = await fetchWithTimeout("https://www.zhihu.com/api/v4/me", {
        headers: { "x-requested-with": "fetch" },
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data?.id ? { nickname: data.name || null, avatarUrl: data.avatar_url || null } : null;
    }
    if (platform === "juejin") {
      const res = await fetchWithTimeout("https://api.juejin.cn/user_api/v1/user/get?not_self=0");
      if (!res.ok) return null;
      const body = await res.json();
      return body?.data?.user_id
        ? { nickname: body.data.user_name || null, avatarUrl: body.data.avatar_large || null }
        : null;
    }
    if (platform === "baijiahao") {
      const res = await fetchWithTimeout(`https://baijiahao.baidu.com/builder/app/appinfo?_=${Date.now()}`);
      if (!res.ok) return null;
      const body = await res.json();
      const user = body?.data?.user;
      return user?.userid ? { nickname: user.name || null, avatarUrl: user.avatar || null } : null;
    }
    if (platform === "bilibili") {
      const res = await fetchWithTimeout("https://api.bilibili.com/x/web-interface/nav");
      if (!res.ok) return null;
      const body = await res.json();
      const data = body?.data;
      return data?.isLogin ? { nickname: data.uname || null, avatarUrl: data.face || null } : null;
    }
    if (platform === "jianshu") {
      const res = await fetchWithTimeout("https://www.jianshu.com/settings/basic.json", {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return null;
      const body = await res.json();
      return body?.data?.nickname
        ? { nickname: body.data.nickname, avatarUrl: body.data.avatar || null }
        : null;
    }
    if (platform === "wechat_mp") {
      const res = await fetchWithTimeout("https://mp.weixin.qq.com/");
      if (!res.ok) return null;
      const html = await res.text();
      if (!/\bt:\s*["']([^"']+)["']\s*\|\|/.test(html)) return null;
      const nick = html.match(/nick_name:\s*["']([^"']+)["']/)?.[1] || null;
      const head = html.match(/head_img:\s*['"]([^'"]+)['"]/)?.[1] || null;
      return { nickname: nick, avatarUrl: head ? head.replace(/^http:\/\//, "https://") : null };
    }
    if (platform === "weibo") {
      const res = await fetchWithTimeout("https://card.weibo.com/article/v5/editor");
      if (!res.ok) return null;
      const html = await res.text();
      const raw = html.match(/config:\s*JSON\.parse\('(.+?)'\)/)?.[1];
      if (!raw) return null;
      const parsed = JSON.parse(raw.replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
      return parsed?.uid ? { nickname: parsed.nick || null, avatarUrl: parsed.avatar_large || null } : null;
    }
    if (platform === "csdn") {
      return { nickname: cookieMap.get("UserNick") || cookieMap.get("UserName") || null, avatarUrl: null };
    }
    if (platform === "cnblogs") {
      const res = await fetchWithTimeout("https://home.cnblogs.com/user/CurrentUserInfo", {
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!res.ok) return null;
      const html = await res.text();
      const nick = html.match(/href="\/u\/[^/]+\/"[^>]*>([^<]+)<\/a>/)?.[1]?.trim()
        || html.match(/href="\/u\/([^/]+)\/"/)?.[1]
        || null;
      const avatar = html.match(/<img[^>]+class="pfs"[^>]+src="([^"]+)"/)?.[1] || null;
      return nick ? { nickname: nick, avatarUrl: avatar ? avatar.replace(/^\/\//, "https://") : null } : null;
    }
    if (platform === "oschina") {
      const res = await fetchWithTimeout("https://apiv1.oschina.net/oschinapi/user/myDetails");
      if (!res.ok) return null;
      const body = await res.json();
      const userVo = body?.result?.userVo;
      return body?.success && body?.result?.userId
        ? { nickname: userVo?.name || String(body.result.userId), avatarUrl: userVo?.portraitUrl || null }
        : null;
    }
    if (platform === "segmentfault") {
      const res = await fetchWithTimeout("https://segmentfault.com/user/settings");
      if (!res.ok) return null;
      const html = await res.text();
      const slug = html.match(/href=["']\/u\/([^"'/?#]+)\/?["']/i)?.[1];
      return slug ? { nickname: decodeURIComponent(slug), avatarUrl: null } : null;
    }
    if (platform === "51cto") {
      const res = await fetchWithTimeout("https://blog.51cto.com/blogger/publish");
      if (!res.ok) return null;
      const html = await res.text();
      const alt = html.match(/<li[^>]*class=["'][^"']*\buser\b[^"']*["'][\s\S]*?<img[^>]*alt=["']([^"']+)["']/i)?.[1];
      return alt ? { nickname: alt.trim(), avatarUrl: null } : null;
    }
    if (platform === "xiaohongshu") {
      const res = await withOriginHeaders("*://creator.xiaohongshu.com/*", "https://creator.xiaohongshu.com", () =>
        fetchWithTimeout("https://creator.xiaohongshu.com/api/galaxy/user/info", {
          headers: { Accept: "application/json, text/plain, */*" },
        }),
      );
      if (!res.ok) return null;
      const body = await res.json();
      return body?.success && body?.data?.userId
        ? { nickname: body.data.userName || String(body.data.userId), avatarUrl: body.data.userAvatar || null }
        : null;
    }
    if (platform === "tencent_dev") {
      const res = await withOriginHeaders("*://cloud.tencent.com/developer/api/*", "https://cloud.tencent.com", () =>
        fetchWithTimeout("https://cloud.tencent.com/developer/api/user/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
      );
      if (!res.ok) return null;
      const body = await res.json();
      return body?.isLogined && body?.userInfo?.nickname
        ? { nickname: body.userInfo.nickname, avatarUrl: body.userInfo.avatarUrl || null }
        : null;
    }
    if (platform === "aliyun_dev") {
      const csrf = cookieMap.get("c_csrf")?.trim();
      if (!csrf) return null;
      const res = await withOriginHeaders("*://developer.aliyun.com/developer/api/*", "https://developer.aliyun.com", () =>
        fetchWithTimeout("https://developer.aliyun.com/developer/api/my/user/getUser", {
          headers: { h_csrf: csrf, "X-XSRF-TOKEN": csrf },
        }),
      );
      if (!res.ok) return null;
      const body = await res.json();
      return body?.success !== false && body?.data?.uccId
        ? { nickname: body.data.nickname || String(body.data.uccId), avatarUrl: body.data.avatar || null }
        : null;
    }
  } catch {
    // Fall back to cookie-presence status when a platform profile endpoint is unreachable.
  }
  return null;
}

async function checkSingleLocalPlatform(platform) {
  if (platform === "toutiao") {
    const identity = await getToutiaoIdentity().catch(() => {
      console.warn("TOUTIAO_PROFILE_UNAVAILABLE");
      return null;
    });
    return {
      authenticated: Boolean(identity),
      nickname: identity?.nickname ?? null,
      avatarUrl: identity?.avatarUrl ?? null,
      checkedAt: Date.now(),
    };
  }
  const cookieMap = await getPlatformCookiesMap(platform);
  const required = SESSION_COOKIE_NAMES[platform] || [];
  const hasCookie = required.some((name) => Boolean(cookieMap.get(name)));
  if (!hasCookie) {
    return { authenticated: false, nickname: null, avatarUrl: null, checkedAt: Date.now() };
  }
  const identity = await probeLocalPlatformIdentity(platform, cookieMap);
  return {
    authenticated: true,
    nickname: identity?.nickname || null,
    avatarUrl: identity?.avatarUrl || null,
    checkedAt: Date.now(),
  };
}

async function checkLocalPlatformsAuth(platforms, forceRefresh = false) {
  const stored = (await chrome.storage.local.get(LOCAL_AUTH_CACHE_KEY))?.[LOCAL_AUTH_CACHE_KEY] || {};
  const now = Date.now();
  const out = {};
  const toCheck = [];
  for (const platform of platforms) {
    const cached = stored[platform];
    if (platform !== "toutiao" && !forceRefresh && cached && now - (cached.checkedAt || 0) < LOCAL_AUTH_TTL_MS) {
      out[platform] = cached;
    } else {
      toCheck.push(platform);
    }
  }
  for (let index = 0; index < toCheck.length; index += 6) {
    const slice = toCheck.slice(index, index + 6);
    const settled = await Promise.all(
      slice.map(async (platform) => [platform, await checkSingleLocalPlatform(platform)]),
    );
    for (const [platform, state] of settled) {
      out[platform] = state;
      stored[platform] = state;
    }
  }
  await chrome.storage.local.set({ [LOCAL_AUTH_CACHE_KEY]: stored });
  return out;
}

async function syncArticleLocally(platform, article, mode = "draft", { senderTabId, requestId, format, signal } = {}) {
  // Toutiao validates the creator session inside the adapter before any upload.
  if (platform !== "toutiao") {
    const cookieMap = await getPlatformCookiesMap(platform);
    const required = SESSION_COOKIE_NAMES[platform] || [];
    if (!required.some((name) => Boolean(cookieMap.get(name)))) {
      return { ok: false, errorCode: "LOCAL_SESSION_MISSING" };
    }
  }

  const notifyProgress = (progress) => {
    if (!Number.isInteger(senderTabId) || !requestId) return;
    try {
      const p = chrome.tabs.sendMessage(senderTabId, {
        type: "LOCAL_SYNC_PROGRESS",
        requestId,
        platform,
        stage: progress?.stage || "",
        current: Number.isInteger(progress?.current) ? progress.current : null,
        total: Number.isInteger(progress?.total) ? progress.total : null,
        message: progress?.message || "",
      });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // Sender tab may have closed.
    }
  };

  return runLocalPlatformAdapter(platform, article, {
    mode: mode === "publish" ? "publish" : "draft",
    format: format === "longArticle" || format === "imageText" ? format : undefined,
    signal,
    onProgress: notifyProgress,
  });
}

async function openTavilyConsoleTab() {
  try {
    await chrome.tabs.create({ url: "https://app.tavily.com/home", active: true });
  } catch {
    // Ignore tab open errors in headless contexts.
  }
}

async function authorizeTavilyConsoleSession(openLoginIfMissing) {
  let cookies = [];
  try {
    cookies = await chrome.cookies.getAll({ url: "https://app.tavily.com/" });
  } catch {
    return { ok: false, loggedIn: false, errorCode: "TAVILY_PERMISSION_MISSING" };
  }
  const nowSec = Date.now() / 1000;
  const validSessionCookies = cookies
    .filter((c) => (c.name === "appSession" || /^appSession\.\d+$/.test(c.name)) && c.value && (!c.expirationDate || c.expirationDate > nowSec))
    .sort((a, b) => {
      const exactA = a.domain === "app.tavily.com" ? 0 : 1;
      const exactB = b.domain === "app.tavily.com" ? 0 : 1;
      if (exactA !== exactB) return exactA - exactB;
      return (b.expirationDate || 0) - (a.expirationDate || 0);
    });
  const dedupedByName = new Map();
  for (const c of validSessionCookies) {
    if (!dedupedByName.has(c.name)) dedupedByName.set(c.name, c.value);
  }
  const chunkNames = [...dedupedByName.keys()].filter((n) => /^appSession\.\d+$/.test(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const appSessionValue = chunkNames.length > 0
    ? chunkNames.map((n) => `${n}=${dedupedByName.get(n)}`).join("; ")
    : (dedupedByName.get("appSession") || "");
  if (!appSessionValue) {
    if (openLoginIfMissing) await openTavilyConsoleTab();
    return { ok: false, loggedIn: false, errorCode: "TAVILY_NOT_LOGGED_IN" };
  }

  try {
    const response = await fetch("https://app.tavily.com/api/account", {
      method: "GET",
      credentials: "include",
      headers: { accept: "application/json" },
    });
    if (response.status === 401 || response.status === 403) {
      if (openLoginIfMissing) await openTavilyConsoleTab();
      return { ok: false, loggedIn: false, errorCode: "TAVILY_SESSION_EXPIRED" };
    }
    if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
      if (openLoginIfMissing) await openTavilyConsoleTab();
      return { ok: false, loggedIn: false, errorCode: "TAVILY_SESSION_EXPIRED" };
    }
    const account = await response.json();
    if (!account || typeof account !== "object") {
      return { ok: false, loggedIn: false, errorCode: "TAVILY_INVALID_RESPONSE" };
    }
    return {
      ok: true,
      loggedIn: true,
      appSession: appSessionValue,
      account: {
        email: typeof account.email === "string" ? account.email : null,
        name: typeof account.name === "string" ? account.name : null,
        usage: typeof account.usage === "number" ? account.usage : null,
        limit: typeof account.limit === "number" ? account.limit : null,
        plan: typeof account.plan_display_name === "string"
          ? account.plan_display_name
          : (typeof account.current_plan === "string" ? account.current_plan : null),
        lastReset: typeof account.last_reset === "string" ? account.last_reset : null,
      },
    };
  } catch {
    return { ok: false, loggedIn: false, errorCode: "TAVILY_NETWORK_ERROR" };
  }
}
