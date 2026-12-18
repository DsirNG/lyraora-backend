(() => {
  const channel = "dinqorai-platform-connector";
  const taskIdPattern = /^[0-9a-f-]{36}$/i;
  const supportedPlatforms = [
    "csdn", "juejin", "wechat_mp", "weibo", "zhihu", "baijiahao", "cnblogs",
    "douyin", "xiaohongshu", "toutiao", "51cto", "jianshu", "segmentfault",
    "oschina", "bilibili", "tencent_dev", "aliyun_dev",
  ];
  const allowedOrigins = new Set([
    "https://lyraora.com",
    "https://www.lyraora.com",
    "https://dinqor.cn",
    "https://www.dinqor.cn",
    "https://xiaod.dpdns.org",
    "http://localhost:5173",
    "http://localhost:3000",
  ]);

  function isAllowedOrigin(origin) {
    if (typeof origin !== "string" || !origin) return false;
    return allowedOrigins.has(origin) || /^https:\/\/[a-z0-9-]+\.xiaod-5yx\.pages\.dev$/i.test(origin);
  }

  function safeDiagnostic(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const diagnostic = {};
    if (typeof value.sitePermissionGranted === "boolean") diagnostic.sitePermissionGranted = value.sitePermissionGranted;
    if (typeof value.sessionCookieFound === "boolean") diagnostic.sessionCookieFound = value.sessionCookieFound;
    if (Number.isInteger(value.cookieCount) && value.cookieCount >= 0 && value.cookieCount <= 1000) {
      diagnostic.cookieCount = value.cookieCount;
    }
    if (value.cookieScopes && typeof value.cookieScopes === "object" && !Array.isArray(value.cookieScopes)) {
      const scopes = {};
      for (const key of ["domain", "userToken", "username", "partitioned", "partitionedToken", "identityHints"]) {
        const count = value.cookieScopes[key];
        if (Number.isInteger(count) && count >= 0 && count <= 1000) scopes[key] = count;
      }
      for (const key of ["cookieStoreMatched", "partitionKeyAvailable"]) {
        if (typeof value.cookieScopes[key] === "boolean") scopes[key] = value.cookieScopes[key];
      }
      if (Object.keys(scopes).length) diagnostic.cookieScopes = scopes;
    }
    if (Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) {
      diagnostic.httpStatus = value.httpStatus;
    }
    if (Number.isInteger(value.responseCode) && value.responseCode >= 100 && value.responseCode <= 599) {
      diagnostic.responseCode = value.responseCode;
    }
    return Object.keys(diagnostic).length ? diagnostic : undefined;
  }

  function sanitizeLocalAuthPlatforms(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    for (const platform of supportedPlatforms) {
      const item = raw[platform];
      if (!item || typeof item !== "object") continue;
      out[platform] = {
        authenticated: item.authenticated === true,
        nickname: typeof item.nickname === "string" ? item.nickname.slice(0, 120) : null,
        avatarUrl: typeof item.avatarUrl === "string" && /^https?:\/\//i.test(item.avatarUrl)
          ? item.avatarUrl.slice(0, 500)
          : null,
        checkedAt: Number.isFinite(item.checkedAt) ? item.checkedAt : Date.now(),
      };
    }
    return out;
  }

  function sendRuntimeMessage(message, onReply) {
    let settled = false;
    const finish = (reply, failed) => {
      if (settled) return;
      settled = true;
      onReply?.(reply, failed);
    };

    try {
      if (!chrome.runtime?.id) {
        finish(null, true);
        return;
      }
      chrome.runtime.sendMessage(message, (reply) => {
        try {
          finish(reply, Boolean(chrome.runtime.lastError));
        } catch {
          finish(null, true);
        }
      });
    } catch {
      finish(null, true);
    }
  }

  function postLocalSyncResult(origin, requestId, platform, reply, failed = false) {
    const ok = !failed && reply?.ok === true;
    window.postMessage({
      channel,
      type: "LOCAL_SYNC_RESULT",
      requestId,
      ok,
      platform,
      deliveryMode: typeof reply?.deliveryMode === "string" ? reply.deliveryMode : null,
      draftOnly: reply?.draftOnly !== false,
      url: typeof reply?.url === "string" && /^https?:\/\//i.test(reply.url) ? reply.url : null,
      errorCode: ok ? null : (typeof reply?.errorCode === "string" ? reply.errorCode : "LOCAL_SYNC_FAILED"),
      message: typeof reply?.message === "string" ? reply.message.slice(0, 240) : null,
    }, origin);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "LOCAL_SYNC_PROGRESS"
      && typeof message.requestId === "string"
      && supportedPlatforms.includes(message.platform)) {
      window.postMessage({
        channel,
        type: "LOCAL_SYNC_PROGRESS",
        requestId: message.requestId,
        platform: message.platform,
        stage: typeof message.stage === "string" ? message.stage.slice(0, 60) : "",
        current: Number.isInteger(message.current) ? message.current : null,
        total: Number.isInteger(message.total) ? message.total : null,
        message: typeof message.message === "string" ? message.message.slice(0, 160) : "",
      }, window.location.origin);
      return false;
    }

    if (message?.type === "LOCAL_SYNC_RESULT"
      && typeof message.requestId === "string"
      && supportedPlatforms.includes(message.platform)) {
      postLocalSyncResult(window.location.origin, message.requestId, message.platform, message, false);
      return false;
    }

    if (message?.type !== "AUTHORIZATION_PROGRESS" || !taskIdPattern.test(message.taskId)
      || !["WAITING_FOR_SESSION", "SUBMITTING", "RETRYING", "COMPLETED", "FAILED"].includes(message.state)) return false;

    const progress = {
      channel,
      type: "AUTHORIZATION_PROGRESS",
      taskId: message.taskId,
      state: message.state,
      errorCode: typeof message.errorCode === "string" ? message.errorCode : null,
    };
    const diagnostic = safeDiagnostic(message.diagnostic);
    if (diagnostic) progress.diagnostic = diagnostic;
    window.postMessage(progress, window.location.origin);
    return false;
  });

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin
      || !isAllowedOrigin(event.origin) || event.data?.channel !== channel) return;

    const message = event.data;
    if (message.type === "PING") {
      sendRuntimeMessage({ type: "PING" }, (reply, failed) => {
        window.postMessage({
          channel,
          type: "PONG",
          requestId: message.requestId,
          available: !failed && Boolean(reply?.available),
          version: !failed && typeof reply?.version === "string" ? reply.version : null,
          localSyncSupported: !failed && reply?.localSyncSupported === true,
          tavilyConsoleSupported: !failed && reply?.tavilyConsoleSupported === true,
        }, event.origin);
      });
      return;
    }
    if (message.type === "TAVILY_AUTHORIZE_CONSOLE" && typeof message.requestId === "string") {
      sendRuntimeMessage({
        type: "TAVILY_AUTHORIZE_CONSOLE",
        openLoginIfMissing: message.openLoginIfMissing !== false,
      }, (reply, failed) => {
        const ok = !failed && reply?.ok === true && typeof reply?.appSession === "string" && reply.appSession.length > 0;
        const account = ok && reply.account && typeof reply.account === "object"
          ? {
            email: typeof reply.account.email === "string" ? reply.account.email.slice(0, 160) : null,
            name: typeof reply.account.name === "string" ? reply.account.name.slice(0, 120) : null,
            usage: typeof reply.account.usage === "number" ? reply.account.usage : null,
            limit: typeof reply.account.limit === "number" ? reply.account.limit : null,
            plan: typeof reply.account.plan === "string" ? reply.account.plan.slice(0, 80) : null,
            lastReset: typeof reply.account.lastReset === "string" ? reply.account.lastReset.slice(0, 64) : null,
          }
          : null;
        window.postMessage({
          channel,
          type: "TAVILY_AUTHORIZE_CONSOLE_RESULT",
          requestId: message.requestId,
          ok,
          loggedIn: !failed && reply?.loggedIn === true,
          appSession: ok ? reply.appSession : null,
          account,
          errorCode: ok ? null : (typeof reply?.errorCode === "string" ? reply.errorCode : "TAVILY_AUTH_FAILED"),
        }, event.origin);
      });
      return;
    }
    if (message.type === "CANCEL" && typeof message.taskId === "string") {
      sendRuntimeMessage({ type: "CANCEL", taskId: message.taskId });
      return;
    }
    if (message.type === "CANCEL_LOCAL_SYNC" && typeof message.requestId === "string") {
      sendRuntimeMessage({ type: "CANCEL_LOCAL_SYNC", requestId: message.requestId });
      return;
    }
    if (message.type === "READ_PROFILE" && typeof message.requestId === "string") {
      sendRuntimeMessage({ type: "READ_WECHAT_PROFILE" }, (reply, failed) => {
        const profile = reply?.profile;
        const ok = !failed && reply?.ok === true && typeof profile?.nickname === "string";
        window.postMessage({
          channel,
          type: "PROFILE_RESULT",
          requestId: message.requestId,
          ok,
          errorCode: ok ? null : (reply?.errorCode || "WECHAT_PROFILE_NOT_FOUND"),
          profile: ok ? {
            nickname: profile.nickname.slice(0, 200),
            avatarUrl: typeof profile.avatarUrl === "string" ? profile.avatarUrl : null,
          } : null,
        }, event.origin);
      });
      return;
    }
    if (message.type === "CHECK_LOCAL_AUTH" && typeof message.requestId === "string") {
      const platforms = Array.isArray(message.platforms)
        ? message.platforms.filter((id) => supportedPlatforms.includes(id))
        : supportedPlatforms;
      sendRuntimeMessage({ type: "CHECK_LOCAL_AUTH", platforms, forceRefresh: message.forceRefresh === true }, (reply, failed) => {
        const ok = !failed && reply?.ok === true;
        window.postMessage({
          channel,
          type: "LOCAL_AUTH_RESULT",
          requestId: message.requestId,
          ok,
          platforms: ok ? sanitizeLocalAuthPlatforms(reply.platforms) : {},
        }, event.origin);
      });
      return;
    }
    if (message.type === "OPEN_LOCAL_LOGIN" && typeof message.requestId === "string"
      && supportedPlatforms.includes(message.platform)) {
      sendRuntimeMessage({ type: "OPEN_LOCAL_LOGIN", platform: message.platform }, (reply, failed) => {
        window.postMessage({
          channel,
          type: "OPEN_LOCAL_LOGIN_RESULT",
          requestId: message.requestId,
          ok: !failed && reply?.ok === true,
          platform: message.platform,
        }, event.origin);
      });
      return;
    }
    if (message.type === "LOCAL_SYNC_ARTICLE" && typeof message.requestId === "string"
      && supportedPlatforms.includes(message.platform)
      && message.article && typeof message.article === "object") {
      const article = {
        title: typeof message.article.title === "string" ? message.article.title.slice(0, 300) : "",
        markdown: typeof message.article.markdown === "string" ? message.article.markdown.slice(0, 500_000) : "",
        html: typeof message.article.html === "string" ? message.article.html.slice(0, 800_000) : "",
        summary: typeof message.article.summary === "string" ? message.article.summary.slice(0, 2000) : "",
        cover: typeof message.article.cover === "string" ? message.article.cover.slice(0, 1000) : "",
        tags: Array.isArray(message.article.tags)
          ? message.article.tags.filter((t) => typeof t === "string").slice(0, 10)
          : [],
      };
      sendRuntimeMessage({
        type: "LOCAL_SYNC_ARTICLE",
        requestId: message.requestId,
        platform: message.platform,
        article,
        mode: message.mode === "publish" ? "publish" : "draft",
        format: message.format === "longArticle" || message.format === "imageText" ? message.format : undefined,
      }, (reply, failed) => {
        if (!failed && reply?.accepted === true) return;
        postLocalSyncResult(event.origin, message.requestId, message.platform, reply, failed);
      });
      return;
    }
    if (message.type !== "START" || typeof message.requestId !== "string"
      || !supportedPlatforms.includes(message.platform)
      || typeof message.taskId !== "string" || typeof message.transferToken !== "string") return;

    sendRuntimeMessage({
      type: "START",
      platform: message.platform,
      taskId: message.taskId,
      transferToken: message.transferToken,
    }, (reply, failed) => {
      window.postMessage({
        channel,
        type: "START_RESULT",
        requestId: message.requestId,
        ok: !failed && Boolean(reply?.ok),
      }, event.origin);
    });
  });
})();
