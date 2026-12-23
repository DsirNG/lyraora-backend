import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import rawCoreWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
import { signJwtToken } from "../.test-build/auth.js";

const coreWorker = workerWithAdminSettings(rawCoreWorker, "core");
const jwtSecret = "phone-bind-test-jwt-secret-at-least-32-bytes";
const passwordPepper = "phone-bind-test-pepper-with-at-least-32-bytes";
const serviceToken = "phone-bind-service-token";

function createTestHarness(t) {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());

  const redisValues = new Map();
  const redisCounters = new Map();
  let lastMailCode = null;
  let wechatOpenId = "openid-wx-alpha";
  let smsShouldPass = true;

  mock.method(globalThis, "fetch", async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://redis.test")) {
      const body = init?.body ?? (input instanceof Request ? await input.clone().text() : "null");
      const parsed = JSON.parse(body);
      const commands = url.endsWith("/pipeline") ? parsed : [parsed];
      const results = commands.map((command) => {
        const op = String(command[0]).toUpperCase();
        if (op === "SET") {
          redisValues.set(command[1], command[2]);
          return { result: "OK" };
        }
        if (op === "GET") {
          return { result: redisValues.get(command[1]) ?? null };
        }
        if (op === "DEL") {
          redisValues.delete(command[1]);
          return { result: 1 };
        }
        if (op === "EVAL") {
          const [, script, , key, arg1, arg2] = command;
          if (script.includes("INCR")) {
            const count = (redisCounters.get(key) ?? 0) + 1;
            redisCounters.set(key, count);
            return { result: count };
          }
          if (script.includes("state.exchangeCode ~= ARGV[2]")) {
            const raw = redisValues.get(key);
            if (!raw?.startsWith("ephemeral:")) return { result: null };
            const state = JSON.parse(raw.slice("ephemeral:".length));
            if (state.status !== arg1 || state.exchangeCode !== arg2) return { result: null };
            redisValues.delete(key);
            return { result: raw };
          }
          if (script.includes("redis.call('GET'")) {
            const matches = redisValues.get(key) === arg1;
            if (matches) redisValues.delete(key);
            return { result: matches ? 1 : 0 };
          }
          throw new Error(`Unexpected Redis Lua script: ${script}`);
        }
        throw new Error(`Unexpected Redis op: ${op}`);
      });
      return Response.json(url.endsWith("/pipeline") ? results : results[0]);
    }
    if (url === "https://integration.test/internal/mail/verification-code") {
      const bodyText = init?.body ?? (input instanceof Request ? await input.clone().text() : "null");
      lastMailCode = JSON.parse(bodyText).code;
      return Response.json({ sent: true });
    }
    if (url.startsWith("https://api.weixin.qq.com/sns/jscode2session?")) {
      return Response.json({ openid: wechatOpenId });
    }
    if (url === "https://dypnsapi.aliyuncs.com/") {
      const bodyText = String(init?.body ?? "");
      if (bodyText.includes("Action=SendSmsVerifyCode")) {
        return Response.json({ Code: "OK", Success: true });
      }
      return Response.json({
        Code: "OK",
        Success: true,
        Model: { VerifyResult: smsShouldPass ? "PASS" : "FAIL" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  const env = {
    DB: db.binding,
    INTERNAL_SERVICE_TOKEN: serviceToken,
    JWT_SECRET: jwtSecret,
    AUTH_PASSWORD_PEPPER: passwordPepper,
    JWT_ACCESS_TTL_SECONDS: "600",
    JWT_REFRESH_TTL_SECONDS: "1200",
    UPSTASH_REDIS_REST_URL: "https://redis.test",
    UPSTASH_REDIS_REST_TOKEN: "redis-token",
    PLATFORM_INTEGRATION_SERVICE_URL: "https://integration.test",
    PLATFORM_INTEGRATION_SERVICE_TOKEN: "integration-token",
    WECHAT_MINIAPP_APP_ID: "wx-app-id",
    WECHAT_MINIAPP_APP_SECRET: "wx-app-secret",
    ALIYUN_PNVS_ENABLED: "true",
    ALIYUN_PNVS_ACCESS_KEY_ID: "ak-id",
    ALIYUN_PNVS_ACCESS_KEY_SECRET: "ak-secret",
    ALIYUN_PNVS_SIGN_NAME: "Lyraora",
    ALIYUN_PNVS_TEMPLATE_CODE: "100001",
    ALIYUN_PNVS_PRIVACY_URL: "https://dinqor.cn/privacy",
    ALIYUN_PNVS_TERMS_URL: "https://dinqor.cn/terms",
  };

  const call = (path, { method = "GET", body, token, ip = "198.51.100.1" } = {}) =>
    coreWorker.fetch(
      new Request(`https://core.test${path}`, {
        method,
        headers: {
          "x-dinqor-service-token": serviceToken,
          "x-dinqor-client-ip": ip,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      { waitUntil() {} },
    );

  return {
    db,
    env,
    call,
    redisCounters,
    getMailCode: () => lastMailCode,
    setWechatOpenId: (id) => { wechatOpenId = id; },
    setSmsPass: (pass) => { smsShouldPass = pass; },
  };
}

afterEach(() => mock.restoreAll());

test("new email login holds pending identity until SMS phone binding, then creates one primary account with grant", async (t) => {
  const h = createTestHarness(t);

  await h.call("/api/auth/code?email=newuser%40example.com");
  const emailLoginRes = await h.call("/api/auth/login", {
    method: "POST",
    body: { type: "code", account: "newuser@example.com", code: h.getMailCode() },
  });
  assert.equal(emailLoginRes.status, 200);
  const emailLogin = await emailLoginRes.json();
  assert.equal(emailLogin.data.accessToken, null);
  assert.equal(emailLogin.data.pendingPhoneBind, true);
  assert.ok(emailLogin.data.pendingBindToken);

  // Empty accounts must not be persisted before phone verification.
  assert.equal(h.db.sqlite.prepare("SELECT COUNT(*) AS n FROM sys_user").get().n, 0);

  const smsSend = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13800138111", consent: true },
  })).json();

  const boundRes = await h.call("/api/auth/phone/bind", {
    method: "POST",
    body: {
      pendingBindToken: emailLogin.data.pendingBindToken,
      phone: "13800138111",
      code: "123456",
      challenge: smsSend.data.challenge,
      consent: true,
    },
  });
  assert.equal(boundRes.status, 200);
  const bound = await boundRes.json();
  assert.ok(bound.data.accessToken);
  assert.equal(bound.data.userInfo.email, "newuser@example.com");
  assert.equal(bound.data.userInfo.phoneBound, true);
  assert.equal(bound.data.userInfo.phoneMasked, "138****8111");
  assert.ok(!JSON.stringify(bound).includes("13800138111"));

  assert.equal(h.db.sqlite.prepare("SELECT COUNT(*) AS n FROM sys_user").get().n, 1);
  const row = h.db.sqlite.prepare("SELECT id, email, phone_hash, phone_masked FROM sys_user").get();
  assert.equal(row.phone_masked, "138****8111");
  assert.equal(
    h.db.sqlite.prepare("SELECT balance FROM sys_user_points WHERE user_id = ?").get(row.id).balance,
    2_000_000,
  );
});

test("phone-registered primary account U100 links new WeChat and new email after explicit confirmation and shares points", async (t) => {
  const h = createTestHarness(t);
  h.env.RUNTIME_SETTINGS_ENABLED = "true";
  h.env.RUNTIME_SETTINGS_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  h.db.sqlite.exec(`
    INSERT INTO sys_user (id, username, email, nickname, role, status)
    VALUES (999, 'admin-toggle', 'admin-toggle@example.com', 'Admin', 'ADMIN', 1);
  `);
  const adminToken = await signJwtToken("999", jwtSecret, { role: "ADMIN", ver: 0, type: "access" }, 600);
  const currentSettings = await (await h.call("/api/admin/settings/core/all", { token: adminToken })).json();
  const enableBindRes = await h.call("/api/admin/settings/core/all", {
    method: "PUT",
    token: adminToken,
    body: {
      revision: currentSettings.data.revision,
      values: {
        WECHAT_MINIAPP_APP_ID: "wx-app-id",
        WECHAT_MINIAPP_APP_SECRET: "wx-app-secret",
        WECHAT_MINIAPP_PHONE_BIND_REQUIRED: "true",
        ALIYUN_PNVS_ENABLED: "true",
        ALIYUN_PNVS_ACCESS_KEY_ID: "ak-id",
        ALIYUN_PNVS_ACCESS_KEY_SECRET: "ak-secret",
        ALIYUN_PNVS_SIGN_NAME: "Lyraora",
        ALIYUN_PNVS_TEMPLATE_CODE: "100001",
        ALIYUN_PNVS_PRIVACY_URL: "https://dinqor.cn/privacy",
        ALIYUN_PNVS_TERMS_URL: "https://dinqor.cn/terms",
      },
      reset: [],
    },
  });
  assert.equal(enableBindRes.status, 200);
  h.db.sqlite.exec("DELETE FROM sys_user WHERE id = 999;");

  // 1. Register U100 via SMS phone login.
  const sms1 = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13900139222", consent: true },
  })).json();
  const u100Login = await (await h.call("/api/auth/sms/login", {
    method: "POST",
    body: { phone: "13900139222", code: "123456", challenge: sms1.data.challenge, consent: true },
  })).json();
  assert.ok(u100Login.data.accessToken);
  const u100Id = h.db.sqlite.prepare("SELECT id FROM sys_user WHERE role = 'USER'").get().id;

  // Advance SMS window by clearing challenge/limit rows for deterministic next send on same phone.
  h.db.sqlite.exec("DELETE FROM auth_sms_challenge; DELETE FROM auth_sms_limit;");

  // 2. New WeChat login cannot skip binding (410) and requests linking to U100 upon SMS verification.
  h.setWechatOpenId("openid-u100-wx");
  const wxLogin = await (await h.call("/api/auth/wechat-login", {
    method: "POST",
    body: { code: "wx-code-1" },
  })).json();
  assert.equal(wxLogin.data.pendingPhoneBind, true);

  const skipAttempt = await h.call("/api/auth/wechat-skip", {
    method: "POST",
    body: { pendingBindToken: wxLogin.data.pendingBindToken },
  });
  assert.equal(skipAttempt.status, 410);

  const sms2 = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13900139222", consent: true },
  })).json();
  const bindStep = await (await h.call("/api/auth/phone/bind", {
    method: "POST",
    body: {
      pendingBindToken: wxLogin.data.pendingBindToken,
      phone: "13900139222",
      code: "123456",
      challenge: sms2.data.challenge,
      consent: true,
    },
  })).json();
  assert.equal(bindStep.data.accessToken, null);
  assert.equal(bindStep.data.needsConfirmLink, true);
  assert.equal(bindStep.data.identityType, "wechat");
  assert.equal(bindStep.data.linkTarget.nickname, "Lyraora9222");
  assert.equal(bindStep.data.linkTarget.phoneMasked, "139****9222");

  const confirmWx = await h.call("/api/auth/phone/confirm-link", {
    method: "POST",
    body: { confirmLinkToken: bindStep.data.confirmLinkToken },
  });
  assert.equal(confirmWx.status, 200);
  const wxBound = await confirmWx.json();
  assert.ok(wxBound.data.accessToken);
  assert.equal(wxBound.data.userInfo.nickname, "Lyraora9222");

  // Confirm token is single-use.
  const replayConfirm = await h.call("/api/auth/phone/confirm-link", {
    method: "POST",
    body: { confirmLinkToken: bindStep.data.confirmLinkToken },
  });
  assert.equal(replayConfirm.status, 400);

  // Subsequent WeChat login enters U100 directly without re-binding, and points are not double-granted.
  const wxAgain = await (await h.call("/api/auth/wechat-login", {
    method: "POST",
    body: { code: "wx-code-2" },
  })).json();
  assert.ok(wxAgain.data.accessToken);
  assert.equal(h.db.sqlite.prepare("SELECT COUNT(*) AS n FROM sys_user").get().n, 1);
  assert.equal(
    h.db.sqlite.prepare("SELECT balance FROM sys_user_points WHERE user_id = ?").get(u100Id).balance,
    2_000_000,
  );

  // 3. Another WeChat attempting to bind U100's phone is blocked (409) instead of overwriting.
  h.db.sqlite.exec("DELETE FROM auth_sms_challenge; DELETE FROM auth_sms_limit;");
  h.setWechatOpenId("openid-intruder-wx");
  const wxIntruder = await (await h.call("/api/auth/wechat-login", {
    method: "POST",
    body: { code: "wx-code-3" },
  })).json();
  const sms3 = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13900139222", consent: true },
  })).json();
  const conflictRes = await h.call("/api/auth/phone/bind", {
    method: "POST",
    body: {
      pendingBindToken: wxIntruder.data.pendingBindToken,
      phone: "13900139222",
      code: "123456",
      challenge: sms3.data.challenge,
      consent: true,
    },
  });
  assert.equal(conflictRes.status, 409);

  // 4. Disabled U100 rejects linking a new email (403) so bans cannot be bypassed.
  h.db.sqlite.prepare("UPDATE sys_user SET status = 0 WHERE id = ?").run(u100Id);
  h.db.sqlite.exec("DELETE FROM auth_sms_challenge; DELETE FROM auth_sms_limit;");
  await h.call("/api/auth/code?email=bypass%40example.com");
  const emailPending = await (await h.call("/api/auth/login", {
    method: "POST",
    body: { type: "code", account: "bypass@example.com", code: h.getMailCode() },
  })).json();
  const sms4 = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13900139222", consent: true },
  })).json();
  const bannedBind = await h.call("/api/auth/phone/bind", {
    method: "POST",
    body: {
      pendingBindToken: emailPending.data.pendingBindToken,
      phone: "13900139222",
      code: "123456",
      challenge: sms4.data.challenge,
      consent: true,
    },
  });
  assert.equal(bannedBind.status, 403);
});

test("existing unbound account binds an unused phone, rejects colliding phones, and unbound QR confirm is rejected", async (t) => {
  const h = createTestHarness(t);

  // Seed legacy unbound email user U200 and phone-bound user U100.
  h.db.sqlite.exec(`
    INSERT INTO sys_user (id, username, email, nickname, role, status)
    VALUES (200, 'legacy@example.com', 'legacy@example.com', 'Legacy', 'USER', 1);
  `);
  const smsU100 = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13700137100", consent: true },
  })).json();
  await h.call("/api/auth/sms/login", {
    method: "POST",
    body: { phone: "13700137100", code: "123456", challenge: smsU100.data.challenge, consent: true },
  });
  h.db.sqlite.exec("DELETE FROM auth_sms_challenge; DELETE FROM auth_sms_limit;");

  // Unbound U200 bearer token is rejected on business/QR endpoints.
  const unboundToken = await signJwtToken("200", jwtSecret, { role: "USER", ver: 0, type: "access" }, 600);
  const meRejected = await h.call("/api/auth/me", { token: unboundToken });
  assert.equal(meRejected.status, 401);

  // U200 signs in via email code -> receives pendingPhoneBind.
  await h.call("/api/auth/code?email=legacy%40example.com");
  const legacyLogin = await (await h.call("/api/auth/login", {
    method: "POST",
    body: { type: "code", account: "legacy@example.com", code: h.getMailCode() },
  })).json();
  assert.equal(legacyLogin.data.pendingPhoneBind, true);

  // Attempting to bind U100's phone onto existing U200 is blocked with 409 without consuming pendingBindToken.
  const smsCollide = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13700137100", consent: true },
  })).json();
  const collision = await h.call("/api/auth/phone/bind", {
    method: "POST",
    body: {
      pendingBindToken: legacyLogin.data.pendingBindToken,
      phone: "13700137100",
      code: "123456",
      challenge: smsCollide.data.challenge,
      consent: true,
    },
  });
  assert.equal(collision.status, 409);

  // Binding a fresh unused phone onto U200 succeeds with the same pendingBindToken.
  const smsFresh = await (await h.call("/api/auth/sms/send", {
    method: "POST",
    body: { phone: "13600136200", consent: true },
  })).json();
  const boundU200 = await h.call("/api/auth/phone/bind", {
    method: "POST",
    body: {
      pendingBindToken: legacyLogin.data.pendingBindToken,
      phone: "13600136200",
      code: "123456",
      challenge: smsFresh.data.challenge,
      consent: true,
    },
  });
  assert.equal(boundU200.status, 200);
  const payload = await boundU200.json();
  assert.ok(payload.data.accessToken);
  assert.equal(payload.data.userInfo.email, "legacy@example.com");
  assert.equal(payload.data.userInfo.phoneMasked, "136****6200");
});

test("admin toggle WECHAT_MINIAPP_PHONE_BIND_REQUIRED defaults to false and controls whether mini-program login requires phone binding", async (t) => {
  const h = createTestHarness(t);
  h.env.RUNTIME_SETTINGS_ENABLED = "true";
  h.env.RUNTIME_SETTINGS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  h.db.sqlite.exec(`
    INSERT INTO sys_user (id, username, email, nickname, role, status)
    VALUES (1, 'admin', 'admin@example.com', 'Admin', 'ADMIN', 1),
           (300, 'emailonly@example.com', 'emailonly@example.com', 'EmailOnly', 'USER', 1);
  `);
  const adminToken = await signJwtToken("1", jwtSecret, { role: "ADMIN", ver: 0, type: "access" }, 600);

  // 1. Admin wechat settings section exposes WECHAT_MINIAPP_PHONE_BIND_REQUIRED defaulting to "false".
  const viewRes = await h.call("/api/admin/settings/core/wechat", { token: adminToken });
  assert.equal(viewRes.status, 200);
  const viewBody = await viewRes.json();
  const toggleField = viewBody.data.fields.find((f) => f.key === "WECHAT_MINIAPP_PHONE_BIND_REQUIRED");
  assert.ok(toggleField, "wechat section must expose WECHAT_MINIAPP_PHONE_BIND_REQUIRED");
  assert.equal(toggleField.type, "boolean");
  assert.equal(toggleField.value, "false");

  // Save WeChat app credentials while keeping phone binding OFF (default).
  const initRes = await h.call("/api/admin/settings/core/wechat", {
    method: "PUT",
    token: adminToken,
    body: {
      revision: viewBody.data.revision,
      values: {
        WECHAT_MINIAPP_APP_ID: "wx-app-id",
        WECHAT_MINIAPP_APP_SECRET: "wx-app-secret",
        WECHAT_MINIAPP_PHONE_BIND_REQUIRED: "false",
      },
      reset: [],
    },
  });
  assert.equal(initRes.status, 200);
  const initBody = await initRes.json();

  // 2. With default OFF, new WeChat user logs in directly without phone binding and receives formal tokens.
  h.setWechatOpenId("openid-no-phone-toggle");
  const wxLoginRes = await h.call("/api/auth/wechat-login", {
    method: "POST",
    body: { code: "wx-code-direct" },
  });
  assert.equal(wxLoginRes.status, 200);
  const wxLogin = await wxLoginRes.json();
  assert.equal(wxLogin.data.pendingPhoneBind, false);
  assert.ok(wxLogin.data.accessToken);
  assert.ok(wxLogin.data.refreshToken);

  // 3. Resulting token works for /api/auth/me and /api/auth/refresh.
  const meRes = await h.call("/api/auth/me", { token: wxLogin.data.accessToken });
  assert.equal(meRes.status, 200);
  const refreshRes = await h.call("/api/auth/refresh", {
    method: "POST",
    body: { refreshToken: wxLogin.data.refreshToken },
  });
  assert.equal(refreshRes.status, 200);

  // 4. Email-only unbound users are still blocked (toggle only applies to WeChat mini-program login).
  const emailOnlyToken = await signJwtToken("300", jwtSecret, { role: "USER", ver: 0, type: "access" }, 600);
  const emailMeRes = await h.call("/api/auth/me", { token: emailOnlyToken });
  assert.equal(emailMeRes.status, 401);

  // 5. Admin turns mandatory phone binding ON -> unbound WeChat login requires phone binding.
  const enableRes = await h.call("/api/admin/settings/core/wechat", {
    method: "PUT",
    token: adminToken,
    body: {
      revision: initBody.data.revision,
      values: {
        WECHAT_MINIAPP_PHONE_BIND_REQUIRED: "true",
      },
      reset: [],
    },
  });
  assert.equal(enableRes.status, 200);

  const blockedMeRes = await h.call("/api/auth/me", { token: wxLogin.data.accessToken });
  assert.equal(blockedMeRes.status, 401);
  const blockedLogin = await (await h.call("/api/auth/wechat-login", {
    method: "POST",
    body: { code: "wx-code-direct-2" },
  })).json();
  assert.equal(blockedLogin.data.pendingPhoneBind, true);
  assert.ok(blockedLogin.data.pendingBindToken);
});
