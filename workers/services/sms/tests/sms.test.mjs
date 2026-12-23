import assert from "node:assert/strict";
import test from "node:test";
import rawWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
import { testD1 } from "../../../scripts/test-d1.mjs";

const worker = workerWithAdminSettings(rawWorker, "sms");
const TOKEN = "a".repeat(64);

function makeEnvironment(overrides = {}) {
  const db = testD1(new URL("../migrations/", import.meta.url));
  return {
    __db: db,
    DB: db.binding,
    INTERNAL_SERVICE_TOKEN: TOKEN,
    HERO_SMS_ENABLED: "true",
    HERO_SMS_API_KEY: "test-key",
    ...overrides,
  };
}

function closeEnvironment(env) {
  env.__db?.close();
}

function userRequest(path, { method = "GET", userId = 7, body, token = TOKEN } = {}) {
  const headers = { "x-dinqor-service-token": token };
  if (userId !== null) headers["x-user-id"] = String(userId);
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://sms.internal${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function internalRequest(path, { method = "GET", body, token = TOKEN } = {}) {
  const headers = { "x-dinqor-service-token": token };
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://sms.internal${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    return handler(url, init);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const text = (value, status = 200) =>
  new Response(value, { status, headers: { "content-type": "text/plain" } });

test("disabled service reports config but rejects purchases", async () => {
  const env = makeEnvironment({ HERO_SMS_ENABLED: "false" });
  try {
    const config = await worker.fetch(userRequest("/api/sms/config"), env);
    assert.equal(config.status, 200);
    assert.equal((await config.json()).data.enabled, false);

    const buy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { service: "tg", country: 2 },
    }), env);
    assert.equal(buy.status, 503);
    assert.equal((await buy.json()).message, "短信接码服务未启用");
  } finally {
    closeEnvironment(env);
  }
});

test("buy, poll and finish round trip stores the ledger and uses provider REST and legacy endpoints", async () => {
  const env = makeEnvironment();
  try {
    await withFetch((url, init) => {
      if (url === "https://hero-sms.com/api/v1/activations" && (init.method ?? "GET") === "POST") {
        assert.equal(init.headers.Authorization, "ApiKey test-key");
        const payload = JSON.parse(init.body);
        assert.deepEqual(payload, { service: "tg", country: 2, amount: 1 });
        return json({
          data: [{
            id: "1001",
            status: 4,
            phone: "79991234567",
            service: "tg",
            country: 2,
            price: 0.5,
            currency: 840,
            verificationType: "sms",
            subtype: 1,
            createdAt: "2026-12-23T10:00:00+00:00",
            expiredAt: "2026-12-23T10:20:00+00:00",
          }],
        });
      }
      if (url.startsWith("https://hero-sms.com/stubs/handler_api.php")) {
        const params = new URL(url).searchParams;
        assert.equal(params.get("api_key"), "test-key");
        assert.equal(params.get("action"), "getStatus");
        assert.equal(params.get("id"), "1001");
        return text("STATUS_OK:123456");
      }
      if (url === "https://hero-sms.com/api/v1/activations/1001/finish" && init.method === "POST") {
        return json({ data: {} });
      }
      throw new Error(`Unexpected fetch: ${init.method} ${url}`);
    }, async () => {
      const buy = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { service: "tg", country: 2 },
      }), env);
      assert.equal(buy.status, 200);
      const bought = (await buy.json()).data.data;
      assert.equal(bought.length, 1);
      assert.equal(bought[0].id, "1001");
      assert.equal(bought[0].phone, "79991234567");
      assert.equal(bought[0].status, 4);

      const list = await worker.fetch(userRequest("/api/sms/activations"), env);
      assert.equal(list.status, 200);
      assert.equal((await list.json()).data.data.length, 1);

      const polled = await worker.fetch(userRequest("/api/sms/activations/1001"), env);
      assert.equal(polled.status, 200);
      const polledRecord = (await polled.json()).data;
      assert.equal(polledRecord.status, 6);
      assert.equal(polledRecord.smsCode, "123456");
      assert.ok(polledRecord.otpReceivedAt);

      const finished = await worker.fetch(userRequest("/api/sms/activations/1001/finish", { method: "POST" }), env);
      assert.equal(finished.status, 200);
      assert.equal((await finished.json()).data.status, 6);
    });
  } finally {
    closeEnvironment(env);
  }
});

test("records are isolated per user and unknown activations return 404", async () => {
  const env = makeEnvironment();
  try {
    await withFetch(() => json({ data: [{
      id: "2002", status: 4, phone: "79990000000", service: "tg", country: 2, price: 0.4,
    }] }), async () => {
      const buy = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { service: "tg", country: 2 },
      }), env);
      assert.equal(buy.status, 200);
    });
    const foreign = await worker.fetch(userRequest("/api/sms/activations/2002", { userId: 8 }), env);
    assert.equal(foreign.status, 404);
    assert.equal((await foreign.json()).message, "接码记录不存在");
  } finally {
    closeEnvironment(env);
  }
});

test("provider errors are mapped to actionable status codes", async () => {
  const env = makeEnvironment();
  try {
    await withFetch((url, init) => {
      if (url === "https://hero-sms.com/api/v1/activations" && init.method === "POST") {
        return json({ title: "NO_NUMBERS", details: "No numbers" }, 404);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }, async () => {
      const response = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { service: "tg", country: 2 },
      }), env);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).message, "暂无可用号码");
    });

    await withFetch(() => json({ data: [{
      id: "3003", status: 4, phone: "79990000001", service: "tg", country: 2, price: 0.4,
    }] }), async () => {
      await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { service: "tg", country: 2 },
      }), env);
    });

    await withFetch((url, init) => {
      if (url === "https://hero-sms.com/api/v1/activations/3003" && init.method === "DELETE") {
        return json({ title: "EARLY_CANCEL_DENIED", details: "OTP received" }, 409);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }, async () => {
      const response = await worker.fetch(userRequest("/api/sms/activations/3003", { method: "DELETE" }), env);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).message, "接码已收到验证码，无法取消");
    });
  } finally {
    closeEnvironment(env);
  }
});

test("rental purchase, prolong options and prolong reuse provider contract", async () => {
  const env = makeEnvironment();
  try {
    await withFetch((url, init) => {
      if (url === "https://hero-sms.com/api/v1/activations" && init.method === "POST") {
        const payload = JSON.parse(init.body);
        assert.equal(payload.duration, 24);
        assert.equal(payload.amount, 1);
        return json({ data: [{
          id: "4004", status: 4, phone: "79990000002", service: "tg", country: 2, price: 1.5,
          subtype: 2, verificationType: "sms",
        }] });
      }
      if (url === "https://hero-sms.com/api/v1/activations/4004/prolong/options") {
        return json({ data: { options: [{ duration: { value: 24, unit: "hour" }, price: 1.2 }] } });
      }
      if (url === "https://hero-sms.com/api/v1/activations/4004/prolong" && init.method === "POST") {
        assert.deepEqual(JSON.parse(init.body), { duration: 24 });
        return json({ data: {} });
      }
      if (url.startsWith("https://hero-sms.com/stubs/handler_api.php")) {
        return text("STATUS_WAIT_CODE");
      }
      throw new Error(`Unexpected fetch: ${init.method} ${url}`);
    }, async () => {
      const buy = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { service: "tg", country: 2, duration: 24 },
      }), env);
      assert.equal(buy.status, 200);
      const record = (await buy.json()).data.data[0];
      assert.equal(record.subtype, 2);
      assert.equal(record.durationHours, 24);

      const options = await worker.fetch(userRequest("/api/sms/activations/4004/prolong/options"), env);
      assert.equal(options.status, 200);
      assert.equal((await options.json()).data[0].price, 1.2);

      const prolonged = await worker.fetch(userRequest("/api/sms/activations/4004/prolong", {
        method: "POST",
        body: { duration: 24 },
      }), env);
      assert.equal(prolonged.status, 200);
      assert.equal((await prolonged.json()).data.durationHours, 48);
    });
  } finally {
    closeEnvironment(env);
  }
});

test("internal routes accept userId from the body and expose balance", async () => {
  const env = makeEnvironment();
  try {
    await withFetch((url, init) => {
      if (url.startsWith("https://hero-sms.com/stubs/handler_api.php") && url.includes("action=getBalance")) {
        return text("ACCESS_BALANCE:12.5");
      }
      if (url === "https://hero-sms.com/api/v1/activations" && init.method === "POST") {
        return json({ data: [{
          id: "5005", status: 4, phone: "79990000003", service: "tg", country: 2, price: 0.4,
        }] });
      }
      throw new Error(`Unexpected fetch: ${init.method} ${url}`);
    }, async () => {
      const missing = await worker.fetch(internalRequest("/internal/sms/activations", {
        method: "POST",
        body: { service: "tg", country: 2 },
      }), env);
      assert.equal(missing.status, 400);
      assert.equal((await missing.json()).message, "用户参数非法");

      const bought = await worker.fetch(internalRequest("/internal/sms/activations", {
        method: "POST",
        body: { userId: 9, service: "tg", country: 2 },
      }), env);
      assert.equal(bought.status, 200);
      assert.equal((await bought.json()).data.data[0].userId, 9);

      const balance = await worker.fetch(internalRequest("/internal/sms/balance?userId=9"), env);
      assert.equal(balance.status, 200);
      assert.equal((await balance.json()).data.balance, 12.5);
    });
  } finally {
    closeEnvironment(env);
  }
});

test("offers query forwards filters and requires a service token", async () => {
  const env = makeEnvironment();
  try {
    await withFetch((url) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/api/v1/activations/offers/sms");
      assert.deepEqual(parsed.searchParams.getAll("services[]"), ["tg", "go"]);
      assert.deepEqual(parsed.searchParams.getAll("countries[]"), ["2", "6"]);
      return json({ data: { tg: { "2": { prices: { default: 0.1 }, counts: { total: 3 } } } }, meta: { page: 1 } });
    }, async () => {
      const response = await worker.fetch(
        userRequest("/api/sms/offers?verificationType=sms&services=tg,go&countries=2,6"),
        env,
      );
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.equal(payload.data.data.tg["2"].prices.default, 0.1);
    });

    const unauthorized = await worker.fetch(userRequest("/api/sms/offers", { token: "wrong" }), env);
    assert.equal(unauthorized.status, 401);
  } finally {
    closeEnvironment(env);
  }
});
