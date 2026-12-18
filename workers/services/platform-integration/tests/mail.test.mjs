import { testD1 } from "../../../scripts/test-d1.mjs";
const databases = [];
import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import rawWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
const integrationWorker = workerWithAdminSettings(rawWorker, "platform-integration");

const serviceToken = "platform-integration-test-token";

function request(body, { token = serviceToken } = {}) {
  return new Request("https://integration.test/internal/mail/verification-code", {
    method: "POST",
    headers: {
      ...(token ? { "x-dinqor-service-token": token } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function environment(overrides = {}) {
  const db = testD1(new URL("../migrations/", import.meta.url));
  databases.push(db);
  return {
    DB: db.binding,
    INTERNAL_SERVICE_TOKEN: serviceToken,
    RESEND_API_KEY: "test-resend-key",
    MAIL_FROM: "noreply@example.com",
    ...overrides,
  };
}

afterEach(() => {
  mock.restoreAll();
  for (const db of databases.splice(0)) db.close();
});

test("verification mail validates its caller and request before delivery", async () => {
  const unauthenticated = await integrationWorker.fetch(
    request({ email: "alice@example.com", code: "123456" }, { token: null }),
    environment(),
  );
  assert.equal(unauthenticated.status, 401);

  const malformed = await integrationWorker.fetch(
    request({ email: "not-an-email", code: "12345" }),
    environment(),
  );
  assert.equal(malformed.status, 400);
});

test("verification mail sends through Resend without logging delivery contents", async () => {
  let deliveredRequest;
  mock.method(globalThis, "fetch", async (input, init) => {
    deliveredRequest = { url: String(input), init };
    return Response.json({ id: "email_test_123" }, { status: 200 });
  });

  const response = await integrationWorker.fetch(
    request({ email: "alice@example.com", code: "805192", purpose: "login" }),
    environment(),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sent: true });
  assert.equal(deliveredRequest.url, "https://api.resend.com/emails");
  assert.equal(deliveredRequest.init.headers.authorization, "Bearer test-resend-key");
  const mail = JSON.parse(deliveredRequest.init.body);
  assert.deepEqual(mail.to, ["alice@example.com"]);
  assert.equal(mail.from, "noreply@example.com");
  assert.equal(mail.subject, "【Lyraora】登录验证码");
  assert.match(mail.text, /805192/);
  assert.match(mail.text, /验证码 5 分钟内有效/);
  assert.match(mail.text, /请勿将验证码告诉任何人/);
  assert.match(mail.html, /<title>Lyraora 登录验证码<\/title>/);
  assert.ok(mail.html.includes('src="https://www.lyraora.com/logo-512.png?v=lyraora2"'));
  assert.match(mail.html, />Lyraora<\/td>/);
  assert.doesNotMatch(mail.html, /Din<span|123456/);
  assert.match(mail.html, /您的 Lyraora 登录验证码是 805192，5 分钟内有效/);
  assert.match(mail.html, />805192<\/div>/);
  assert.match(mail.html, /验证码 5 分钟内有效/);
  assert.match(mail.html, /请勿将验证码告诉任何人/);
  assert.ok(mail.html.includes('href="https://www.lyraora.com"'));
});

test("verification mail matches the purpose in both formats and falls back safely", async () => {
  let mail;
  mock.method(globalThis, "fetch", async (_, init) => {
    mail = JSON.parse(init.body);
    return Response.json({ id: "mail" });
  });
  const env = environment();
  for (const [purpose, title, page] of [
    ["reset", "重置密码验证码", "重置密码"],
    ["bind", "绑定邮箱验证码", "邮箱绑定"],
    ["task", "任务通知邮箱验证码", "任务通知设置"],
    [undefined, "身份验证码", "发起本次验证的"],
    ["<bad>", "身份验证码", "发起本次验证的"],
  ]) {
    const res = await integrationWorker.fetch(request({ email: "alice@example.com", code: "805192", purpose }), env);
    assert.equal(res.status, 200);
    assert.equal(mail.subject, `【Lyraora】${title}`);
    for (const body of [mail.html, mail.text]) {
      assert.ok(body.includes(title) && body.includes(page + "页面") && body.includes("805192"));
      assert.doesNotMatch(body, /登录|<bad>/);
    }
  }
});

test("verification mail reports missing configuration and Resend failures safely", async () => {
  const missingConfig = await integrationWorker.fetch(
    request({ email: "alice@example.com", code: "123456" }),
    environment({ RESEND_API_KEY: undefined }),
  );
  assert.equal(missingConfig.status, 503);

  mock.method(globalThis, "fetch", async () => new Response("provider error", { status: 500 }));
  const failedDelivery = await integrationWorker.fetch(
    request({ email: "alice@example.com", code: "123456" }),
    environment(),
  );
  assert.equal(failedDelivery.status, 503);
  assert.doesNotMatch(await failedDelivery.text(), /provider error|123456|test-resend-key/);
});
