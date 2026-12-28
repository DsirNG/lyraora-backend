import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { afterEach, mock } from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import agentWorker from "../.test-build/index.js";

const serviceToken = "agent-service-test-token";
const coreServiceToken = "core-service-test-token";
const jwtSecret = "agent-test-jwt-secret-at-least-32-bytes";
const encryptionKey = Buffer.alloc(32, 77).toString("base64");

afterEach(() => mock.restoreAll());

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signToken(sub = "42") {
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({ sub, exp: Math.floor(Date.now() / 1000) + 300, type: "access" });
  const content = `${header}.${payload}`;
  return `${content}.${createHmac("sha256", jwtSecret).update(content).digest("base64url")}`;
}

function createEnv(db) {
  return {
    DB: db.binding,
    INTERNAL_SERVICE_TOKEN: serviceToken,
    CORE_SERVICE_URL: "https://core.test",
    CORE_SERVICE_TOKEN: coreServiceToken,
    JWT_SECRET: jwtSecret,
    RUNTIME_SETTINGS_ENABLED: "true",
    RUNTIME_SETTINGS_ENCRYPTION_KEY: encryptionKey,
  };
}

function configRequest(method = "GET", userId = "42") {
  const headers = { "x-dinqor-service-token": serviceToken };
  if (userId) {
    headers.authorization = `Bearer ${signToken(userId)}`;
    headers["x-dinqor-authenticated-user-id"] = String(userId);
  }
  return new Request("https://agent.test/api/agent/config", { method, headers });
}

function preferenceRequest(body, userId = "42", method = "PUT") {
  const headers = {
    "x-dinqor-service-token": serviceToken,
    "content-type": "application/json",
  };
  if (userId) {
    headers.authorization = `Bearer ${signToken(userId)}`;
    headers["x-dinqor-authenticated-user-id"] = String(userId);
  }
  return new Request("https://agent.test/api/agent/config/preferences", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function adminRuntimePut(body) {
  return new Request("https://agent.test/api/admin/runtime-settings/agent", {
    method: "PUT",
    headers: {
      "x-dinqor-service-token": serviceToken,
      "x-user-id": "1",
      "x-user-role": "ADMIN",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("GET /api/agent/config is publicly readable without authentication and defaults miniapp chat to off", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const response = await agentWorker.fetch(configRequest("GET", null), createEnv(db));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.deepEqual(body.data, {
      availableModels: [], defaultModel: null,
      approvalMode: "ask",
      chatEnabled: false,
      webChatEnabled: false,
      miniappChatEnabled: false,
      miniappChatAdminEnabled: true,
      userMiniappChatEnabled: false,
    });
  } finally {
    db.close();
  }
});

test("GET /api/agent/config degrades invalid tokens to unauthenticated defaults instead of 401", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const response = await agentWorker.fetch(
      new Request("https://agent.test/api/agent/config", {
        method: "GET",
        headers: {
          "x-dinqor-service-token": serviceToken,
          authorization: "Bearer invalid.token.value",
        },
      }),
      createEnv(db),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.miniappChatEnabled, false);
    assert.equal(body.data.miniappChatAdminEnabled, true);
    assert.equal(body.data.userMiniappChatEnabled, false);
  } finally {
    db.close();
  }
});

test("POST /api/agent/config returns 405", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const response = await agentWorker.fetch(configRequest("POST", "42"), createEnv(db));
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    db.close();
  }
});

test("PUT /api/agent/config/preferences requires auth and validates boolean payload", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = createEnv(db);
    const unauth = await agentWorker.fetch(preferenceRequest({ miniappChatEnabled: true }, null), env);
    assert.equal(unauth.status, 401);

    const invalid = await agentWorker.fetch(preferenceRequest({ miniappChatEnabled: "yes" }, "42"), env);
    assert.equal(invalid.status, 400);
  } finally {
    db.close();
  }
});

test("User miniapp chat preference is per-user, defaults to off, and is gated by admin master switch", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = createEnv(db);

    // Default for logged-in user 42: admin switch is on by default, user switch is off by default.
    let body = await (await agentWorker.fetch(configRequest("GET", "42"), env)).json();
    assert.deepEqual(body.data, {
      availableModels: [], defaultModel: null,
      approvalMode: "ask",
      chatEnabled: false,
      webChatEnabled: false,
      miniappChatEnabled: false,
      miniappChatAdminEnabled: true,
      userMiniappChatEnabled: false,
    });

    // User 42 turns on miniapp chat preference.
    const enableRes = await agentWorker.fetch(preferenceRequest({ miniappChatEnabled: true }, "42"), env);
    assert.equal(enableRes.status, 200);
    body = await enableRes.json();
    assert.deepEqual(body.data, {
      approvalMode: "ask",
      chatEnabled: false,
      webChatEnabled: false,
      miniappChatEnabled: true,
      miniappChatAdminEnabled: true,
      userMiniappChatEnabled: true,
    });

    // User 42 sees it enabled, user 99 still sees it disabled, anonymous sees it disabled.
    const u42 = await (await agentWorker.fetch(configRequest("GET", "42"), env)).json();
    const u99 = await (await agentWorker.fetch(configRequest("GET", "99"), env)).json();
    const anon = await (await agentWorker.fetch(configRequest("GET", null), env)).json();
    assert.equal(u42.data.miniappChatEnabled, true);
    assert.equal(u99.data.miniappChatEnabled, false);
    assert.equal(anon.data.miniappChatEnabled, false);

    // Admin turns off AGENT_MINIAPP_CHAT_ENABLED -> forces off for everyone and blocks user toggle.
    const disableAdminRes = await agentWorker.fetch(
      adminRuntimePut({
        revision: 0,
        values: { AGENT_CHAT_ENABLED: "true", AGENT_MINIAPP_CHAT_ENABLED: "false" },
        reset: [],
      }),
      env,
    );
    assert.equal(disableAdminRes.status, 200);

    body = await (await agentWorker.fetch(configRequest("GET", "42"), env)).json();
    assert.deepEqual(body.data, {
      availableModels: [], defaultModel: null,
      approvalMode: "ask",
      chatEnabled: true,
      webChatEnabled: true,
      miniappChatEnabled: false,
      miniappChatAdminEnabled: false,
      userMiniappChatEnabled: true,
    });

    const blockedPut = await agentWorker.fetch(preferenceRequest({ miniappChatEnabled: false }, "42"), env);
    assert.equal(blockedPut.status, 403);

    // Admin re-enables AGENT_MINIAPP_CHAT_ENABLED -> user 42's preference applies again and can be toggled off.
    const reenableAdminRes = await agentWorker.fetch(
      adminRuntimePut({
        revision: 1,
        values: { AGENT_CHAT_ENABLED: "false", AGENT_MINIAPP_CHAT_ENABLED: "true" },
        reset: [],
      }),
      env,
    );
    assert.equal(reenableAdminRes.status, 200);

    body = await (await agentWorker.fetch(configRequest("GET", "42"), env)).json();
    assert.equal(body.data.miniappChatEnabled, true);

    const disableUserRes = await agentWorker.fetch(preferenceRequest({ miniappChatEnabled: false }, "42"), env);
    assert.equal(disableUserRes.status, 200);
    body = await disableUserRes.json();
    assert.equal(body.data.miniappChatEnabled, false);
    assert.equal(body.data.userMiniappChatEnabled, false);
  } finally {
    db.close();
  }
});

test("admin execution settings enforce limits and persist per Agent runtime", async () => {
  const db=testD1(new URL("../migrations/",import.meta.url));
  try {
    const env=createEnv(db);
    const save=values=>agentWorker.fetch(adminRuntimePut({revision:0,values,reset:[]}),env);
    assert.equal((await save({AGENT_EXEC_PAID_EDIT_LIMIT:"2"})).status,400);
    const saved=await save({AGENT_EXEC_MAX_SEGMENTS:"3",AGENT_EXEC_AUTO_CONTINUE:"false",AGENT_EXEC_REVIEW_LIMIT:"0"});
    assert.equal(saved.status,200);
    const fields=(await saved.json()).data.fields;
    assert.equal(fields.find(f=>f.key==="AGENT_EXEC_AUTO_CONTINUE").value,"false");
    assert.equal(fields.find(f=>f.key==="AGENT_EXEC_MAX_SEGMENTS").value,"3");
    assert.equal(fields.find(f=>f.key==="AGENT_EXEC_REVIEW_LIMIT").value,"0");
  } finally {db.close();}
});
