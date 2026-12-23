import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("stale extension contexts fail closed without uncaught sendMessage errors", async () => {
  const source = await readFile(new URL("../content-bridge.js", import.meta.url), "utf8");
  const windowListeners = new Map();
  const postedMessages = [];
  const origin = "http://localhost:3000";
  let extensionListener;
  const window = {
    location: { origin },
    addEventListener(type, listener) { windowListeners.set(type, listener); },
    postMessage(message) { postedMessages.push(message); },
  };
  const chrome = {
    runtime: {
      id: "connector-extension",
      onMessage: { addListener(listener) { extensionListener = listener; } },
      sendMessage() { throw new Error("Extension context invalidated"); },
    },
  };

  runInNewContext(source, { chrome, window });
  const receiveMessage = windowListeners.get("message");
  const sendPageMessage = (data) => receiveMessage({ source: window, origin, data });

  assert.doesNotThrow(() => sendPageMessage({ channel: "dinqorai-platform-connector", type: "CANCEL", taskId: "123e4567-e89b-42d3-a456-426614174000" }));
  assert.doesNotThrow(() => sendPageMessage({ channel: "dinqorai-platform-connector", type: "PING", requestId: "ping-1" }));
  assert.equal(postedMessages.at(-1).type, "PONG");
  assert.equal(postedMessages.at(-1).available, false);

  assert.doesNotThrow(() => sendPageMessage({
    channel: "dinqorai-platform-connector",
    type: "START",
    requestId: "start-1",
    platform: "csdn",
    taskId: "123e4567-e89b-42d3-a456-426614174001",
    transferToken: "A".repeat(43),
  }));
  assert.equal(postedMessages.at(-1).type, "START_RESULT");
  assert.equal(postedMessages.at(-1).ok, false);

  extensionListener({
    type: "AUTHORIZATION_PROGRESS",
    taskId: "123e4567-e89b-42d3-a456-426614174002",
    state: "WAITING_FOR_SESSION",
    errorCode: "SESSION_COOKIE_MISSING",
    diagnostic: {
      sitePermissionGranted: true,
      sessionCookieFound: false,
      cookieCount: 12,
      cookie: "secret",
      cookieScopes: {
        domain: 2,
        userToken: 1,
        username: 3,
        partitioned: 4,
        partitionedToken: 5,
        identityHints: 2,
        cookieStoreMatched: true,
        partitionKeyAvailable: false,
        UserToken: "secret",
      },
    },
  });
  assert.equal(postedMessages.at(-1).errorCode, "SESSION_COOKIE_MISSING");
  assert.equal(JSON.stringify(postedMessages.at(-1).diagnostic), JSON.stringify({
    sitePermissionGranted: true,
    sessionCookieFound: false,
    cookieCount: 12,
    cookieScopes: {
      domain: 2,
      userToken: 1,
      username: 3,
      partitioned: 4,
      partitionedToken: 5,
      identityHints: 2,
      cookieStoreMatched: true,
      partitionKeyAvailable: false,
    },
  }));
});

test("forwards local auth checks and local article sync without leaking raw cookie fields", async () => {
  const source = await readFile(new URL("../content-bridge.js", import.meta.url), "utf8");
  const windowListeners = new Map();
  const postedMessages = [];
  const origin = "https://937fdd35.xiaod-5yx.pages.dev";
  const window = {
    location: { origin },
    addEventListener(type, listener) { windowListeners.set(type, listener); },
    postMessage(message) { postedMessages.push(message); },
  };
  const chrome = {
    runtime: {
      id: "connector-extension",
      onMessage: { addListener() {} },
      sendMessage(message, callback) {
        if (message.type === "CHECK_LOCAL_AUTH") {
          callback({
            ok: true,
            platforms: {
              zhihu: {
                authenticated: true,
                nickname: "知乎作者",
                avatarUrl: "https://pic.zhimg.com/avatar.jpg",
                cookie: "z_c0=secret",
                checkedAt: 1700000000000,
              },
            },
          });
          return;
        }
        if (message.type === "LOCAL_SYNC_ARTICLE") {
          callback({
            ok: true,
            deliveryMode: "api_draft",
            url: "https://zhuanlan.zhihu.com/p/123/edit",
          });
        }
      },
    },
  };

  runInNewContext(source, { chrome, window });
  const receiveMessage = windowListeners.get("message");
  receiveMessage({
    source: window,
    origin,
    data: { channel: "dinqorai-platform-connector", type: "CHECK_LOCAL_AUTH", requestId: "auth-1", platforms: ["zhihu"] },
  });
  assert.equal(postedMessages.at(-1).type, "LOCAL_AUTH_RESULT");
  assert.equal(postedMessages.at(-1).ok, true);
  assert.equal(postedMessages.at(-1).platforms.zhihu.authenticated, true);
  assert.equal(postedMessages.at(-1).platforms.zhihu.nickname, "知乎作者");
  assert.equal("cookie" in postedMessages.at(-1).platforms.zhihu, false);

  receiveMessage({
    source: window,
    origin,
    data: {
      channel: "dinqorai-platform-connector",
      type: "LOCAL_SYNC_ARTICLE",
      requestId: "sync-1",
      platform: "zhihu",
      article: { title: "测试标题", markdown: "# Hello", html: "<h1>Hello</h1>" },
    },
  });
  assert.equal(postedMessages.at(-1).type, "LOCAL_SYNC_RESULT");
  assert.equal(postedMessages.at(-1).ok, true);
  assert.equal(postedMessages.at(-1).deliveryMode, "api_draft");
  assert.equal(postedMessages.at(-1).url, "https://zhuanlan.zhihu.com/p/123/edit");
});

test("waits for pushed LOCAL_SYNC_RESULT when background acknowledges accepted=true", async () => {
  const source = await readFile(new URL("../content-bridge.js", import.meta.url), "utf8");
  const windowListeners = new Map();
  const postedMessages = [];
  const origin = "https://xiaod.dpdns.org";
  let extensionListener;
  const window = {
    location: { origin },
    addEventListener(type, listener) { windowListeners.set(type, listener); },
    postMessage(message) { postedMessages.push(message); },
  };
  const chrome = {
    runtime: {
      id: "connector-extension",
      onMessage: { addListener(listener) { extensionListener = listener; } },
      sendMessage(message, callback) {
        if (message.type === "LOCAL_SYNC_ARTICLE") {
          callback({ ok: true, accepted: true });
        }
      },
    },
  };

  runInNewContext(source, { chrome, window });
  const receiveMessage = windowListeners.get("message");
  receiveMessage({
    source: window,
    origin,
    data: {
      channel: "dinqorai-platform-connector",
      type: "LOCAL_SYNC_ARTICLE",
      requestId: "sync-async-1",
      platform: "douyin",
      article: { title: "抖音长文", markdown: "# Hi", html: "<h1>Hi</h1>" },
    },
  });
  assert.equal(postedMessages.length, 0);

  extensionListener({
    type: "LOCAL_SYNC_RESULT",
    requestId: "sync-async-1",
    platform: "douyin",
    ok: true,
    deliveryMode: "api_draft",
    draftOnly: true,
    url: "https://creator.douyin.com/creator-micro/content/post/article?enter_from=draft&creation_id=abc",
  });
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].type, "LOCAL_SYNC_RESULT");
  assert.equal(postedMessages[0].requestId, "sync-async-1");
  assert.equal(postedMessages[0].ok, true);
  assert.equal(postedMessages[0].platform, "douyin");
});

test("Lyraora production pages load the bridge and receive a connector reply", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const bridge = manifest.content_scripts.find(entry => entry.js.includes("content-bridge.js"));
  const source = await readFile(new URL("../content-bridge.js", import.meta.url), "utf8");
  for (const origin of ["https://www.lyraora.com", "https://lyraora.com"]) {
    assert.ok(bridge.matches.includes(origin + "/*"));
    assert.ok(manifest.host_permissions.includes(origin + "/*"));
    let listen, reply;
    const window = {
      location: { origin },
      addEventListener(name, handler) { if (name === "message") listen = handler; },
      postMessage(message) { reply = message; },
    };
    const chrome = { runtime: {
      id: "connector", onMessage: { addListener() {} },
      sendMessage(_, done) { done({ available: true, version: manifest.version, localSyncSupported: true }); },
    } };
    runInNewContext(source, { chrome, window });
    listen({ source: window, origin, data: { channel: "dinqorai-platform-connector", type: "PING", requestId: "probe" } });
    assert.equal(reply.type, "PONG");
    assert.equal(reply.available, true);
    assert.equal(reply.localSyncSupported, true);
    assert.equal(reply.version, manifest.version);
  }
});
