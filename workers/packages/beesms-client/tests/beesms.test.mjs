import assert from "node:assert/strict";
import test from "node:test";
import {
  BeeSmsClient,
  BeeSmsError,
  BEE_CAPABILITIES,
  isBeePurchaseRefundable,
} from "../.test-build/index.js";

const API_KEY = "bee-test-secret-key-123456";

function mockFetch(handler) {
  const calls = [];
  const impl = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init, apiKey: url.searchParams.get("api_key"), action: url.searchParams.get("action") });
    const result = await handler(url, init, calls.length);
    if (result instanceof Response) return result;
    const { status = 200, body, type } = result;
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const contentType = type || (typeof body === "string" ? "text/plain; charset=UTF-8" : "application/json");
    return new Response(text, { status, headers: { "content-type": contentType } });
  };
  impl.calls = calls;
  return impl;
}

test("getBalance parses ACCESS_BALANCE in USD and passes api_key via query GET", async () => {
  const fetchImpl = mockFetch(() => ({ body: "ACCESS_BALANCE:109.78" }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  const balance = await client.getBalance();
  assert.equal(balance, 109.78);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url.origin, "https://api.bee-sms.com");
  assert.equal(fetchImpl.calls[0].url.pathname, "/stubs/handler_api.php");
  assert.equal(fetchImpl.calls[0].apiKey, API_KEY);
  assert.equal(fetchImpl.calls[0].action, "getBalance");
  assert.equal(fetchImpl.calls[0].init.method, "GET");
  assert.equal(fetchImpl.calls[0].init.redirect, "manual");
});

test("missing api key rejects without calling fetch", async () => {
  const fetchImpl = mockFetch(() => ({ body: "ACCESS_BALANCE:1" }));
  const client = new BeeSmsClient({ apiKey: "  ", fetchImpl });
  await assert.rejects(client.getBalance(), (err) => {
    assert.ok(err instanceof BeeSmsError);
    assert.equal(err.code, "MISSING_API_KEY");
    return true;
  });
  assert.equal(fetchImpl.calls.length, 0);
});

test("getPrices normalizes nested map, sorts by USD price, and rejects JSON error at HTTP 200", async () => {
  const fetchImpl = mockFetch((url) => {
    if (url.searchParams.get("country") === "187") {
      return { body: { title: "BAD_SERVICE", details: "service is invalid", info: {} } };
    }
    return {
      body: {
        "16": { tg: { cost: 0.31, count: 40, physicalCount: 40 } },
        "187": { tg: { cost: 0.2, count: 1500, physicalCount: 1400 }, wa: { cost: 0.5, count: 12 } },
      },
    };
  });
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  const offers = await client.getPrices();
  assert.deepEqual(offers, [
    { country: 187, service: "tg", priceUsd: 0.2, count: 1500, physicalCount: 1400 },
    { country: 16, service: "tg", priceUsd: 0.31, count: 40, physicalCount: 40 },
    { country: 187, service: "wa", priceUsd: 0.5, count: 12, physicalCount: 12 },
  ]);

  await assert.rejects(client.getPrices({ country: 187 }), (err) => {
    assert.equal(err.code, "BAD_SERVICE");
    assert.equal(err.status, 422);
    return true;
  });
});

test("buyActivation sends USD maxPrice and maps getNumberV2 response without operator params", async () => {
  const fetchImpl = mockFetch(() => ({
    body: {
      activationId: "2541517119212500009",
      phoneNumber: "79001234567",
      activationCost: 0.2,
      currency: 840,
      countryCode: 2,
      countryPhoneCode: 7,
      canGetAnotherSms: true,
      activationTime: "2026-06-13T10:30:45Z",
      activationEndTime: "2026-06-13T10:50:45Z",
      activationOperator: "",
    },
  }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl, referId: "ref-42" });
  const order = await client.buyActivation({ service: "TG", country: 2, maxPriceUsd: 0.35 });
  assert.equal(order.id, "2541517119212500009");
  assert.equal(order.phone, "79001234567");
  assert.equal(order.priceUsd, 0.2);
  assert.equal(order.currency, 840);
  assert.equal(order.countryCode, 2);
  assert.equal(order.countryPhoneCode, 7);
  assert.equal(order.canGetAnotherSms, true);
  assert.equal(order.activationEndTime, "2026-06-13T10:50:45Z");
  assert.equal(order.operator, undefined);

  const q = fetchImpl.calls[0].url.searchParams;
  assert.equal(q.get("action"), "getNumberV2");
  assert.equal(q.get("service"), "tg");
  assert.equal(q.get("country"), "2");
  assert.equal(q.get("maxPrice"), "0.35");
  assert.equal(q.get("ref"), "ref-42");
  assert.equal(q.get("operator"), null);
  assert.equal(q.get("phoneException"), null);
});

test("buyActivation treats HTTP 200 {title:NO_NUMBERS} as definite refundable NO_NUMBERS", async () => {
  const fetchImpl = mockFetch(() => ({
    status: 200,
    body: { title: "NO_NUMBERS", details: "no numbers available", info: {} },
  }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  await assert.rejects(client.buyActivation({ service: "tg", country: 187, maxPriceUsd: 0.5 }), (err) => {
    assert.ok(err instanceof BeeSmsError);
    assert.equal(err.code, "NO_NUMBERS");
    assert.equal(err.status, 404);
    assert.equal(isBeePurchaseRefundable(err), true);
    return true;
  });
});

test("buyActivation maps rich JSON errors and keeps SERVER_ERROR non-refundable", async () => {
  const cases = [
    { status: 400, body: { title: "WRONG_MAX_PRICE", details: "The maximum price is less than the permitted price", info: { min: 0.2 } }, code: "WRONG_MAX_PRICE", httpStatus: 400, refundable: true },
    { status: 402, body: { title: "NO_BALANCE", details: "Payment Required", info: {} }, code: "NO_BALANCE", httpStatus: 402, refundable: true },
    { status: 401, body: { title: "BAD_KEY", details: "Unauthorized", info: {} }, code: "BAD_KEY", httpStatus: 401, refundable: true },
    { status: 403, body: { title: "BANNED", details: "Account is banned", info: {} }, code: "BANNED", httpStatus: 403, refundable: true },
    { status: 403, body: { title: "CHANNELS_LIMIT", details: "concurrency", info: { current_threads: 3, max_allowed: 2 } }, code: "CHANNELS_LIMIT", httpStatus: 429, refundable: true },
    { status: 422, body: { title: "UNPROCESSABLE_ENTITY", details: "Validation failed", info: { code: "INVALID" } }, code: "UNPROCESSABLE_ENTITY", httpStatus: 422, refundable: true },
    { status: 503, body: { title: "SERVER_ERROR", details: "Server Gone", info: {} }, code: "SERVER_ERROR", httpStatus: 503, refundable: false },
  ];
  for (const item of cases) {
    const fetchImpl = mockFetch(() => ({ status: item.status, body: item.body }));
    const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
    await assert.rejects(client.buyActivation({ service: "tg", country: 2, maxPriceUsd: 0.1 }), (err) => {
      assert.ok(err instanceof BeeSmsError, `expected BeeSmsError for ${item.code}`);
      assert.equal(err.code, item.code);
      assert.equal(err.status, item.httpStatus);
      assert.equal(err.refundable, item.refundable);
      assert.equal(isBeePurchaseRefundable(err), item.refundable);
      if (item.code === "WRONG_MAX_PRICE") assert.equal(err.minPrice, 0.2);
      return true;
    });
  }
});

test("buyActivation treats text SERVER_ERROR at HTTP 200 and malformed bodies as NON-refundable", async () => {
  for (const body of ["SERVER_ERROR", "some unexpected garbage", '{"activationCost":"oops"}']) {
    const fetchImpl = mockFetch(() => ({ status: 200, body }));
    const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
    await assert.rejects(client.buyActivation({ service: "tg", country: 2 }), (err) => {
      assert.ok(err instanceof BeeSmsError);
      assert.equal(isBeePurchaseRefundable(err), false, `body ${body} must not be refundable`);
      return true;
    });
  }
});

test("buyActivation timeout and network failures are NON-refundable", async () => {
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl: hangingFetch, timeoutMs: 20 });
  await assert.rejects(client.buyActivation({ service: "tg", country: 2 }), (err) => {
    assert.ok(err instanceof BeeSmsError);
    assert.equal(err.code, "TIMEOUT");
    assert.equal(isBeePurchaseRefundable(err), false);
    return true;
  });

  const networkFail = async () => {
    throw new Error("connect ECONNRESET");
  };
  const client2 = new BeeSmsClient({ apiKey: API_KEY, fetchImpl: networkFail });
  await assert.rejects(client2.buyActivation({ service: "tg", country: 2 }), (err) => {
    assert.equal(err.code, "NETWORK_ERROR");
    assert.equal(isBeePurchaseRefundable(err), false);
    return true;
  });
});

test("local validation rejects invalid country/maxPrice without network call", async () => {
  const fetchImpl = mockFetch(() => ({ body: {} }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  await assert.rejects(client.buyActivation({ service: "tg", country: -1 }), (err) => err.code === "INVALID_COUNTRY" && err.refundable);
  await assert.rejects(client.buyActivation({ service: "tg", country: 2.5 }), (err) => err.code === "INVALID_COUNTRY");
  await assert.rejects(client.buyActivation({ service: "tg", country: 2, maxPriceUsd: 0 }), (err) => err.code === "WRONG_MAX_PRICE");
  assert.equal(fetchImpl.calls.length, 0);
});

test("error messages never leak api_key and redirects are not followed", async () => {
  const echoFetch = mockFetch(() => ({
    status: 401,
    body: `BAD_KEY: invalid ${API_KEY}`,
  }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl: echoFetch });
  await assert.rejects(client.getBalance(), (err) => {
    assert.ok(!err.message.includes(API_KEY));
    return true;
  });

  const redirectClient = new BeeSmsClient({
    apiKey: API_KEY,
    fetchImpl: async () => new Response("", { status: 302, headers: { location: "https://evil.example/?x=1" } }),
  });
  await assert.rejects(redirectClient.getBalance(), (err) => err.code === "UNEXPECTED_REDIRECT" && err.status === 502);
});

test("getStatus distinguishes waiting, code and cancel; NO_ACTIVATION throws 404", async () => {
  const responses = ["STATUS_WAIT_CODE", "STATUS_OK:429916", "STATUS_CANCEL", "NO_ACTIVATION"];
  let i = 0;
  const fetchImpl = mockFetch(() => ({ body: responses[i++] }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });

  assert.deepEqual(await client.getStatus("1"), { state: "waiting", code: null });
  assert.deepEqual(await client.getStatus("1"), { state: "ok", code: "429916" });
  assert.deepEqual(await client.getStatus("1"), { state: "cancel", code: null });
  await assert.rejects(client.getStatus("missing"), (err) => err.code === "NO_ACTIVATION" && err.status === 404);
});

test("getStatusV2 returns sms code and full text, handles null sms", async () => {
  let next = { verificationType: 0, sms: { dateTime: "2026-06-13T10:35:12Z", code: "429916", text: "Your verification code is 429916" }, call: null };
  const fetchImpl = mockFetch(() => ({ body: next }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  const detail = await client.getStatusV2("x");
  assert.equal(detail.verificationType, 0);
  assert.equal(detail.sms.code, "429916");
  assert.equal(detail.sms.text, "Your verification code is 429916");

  next = { verificationType: 0, sms: null, call: null };
  const empty = await client.getStatusV2("x");
  assert.equal(empty.sms, null);
});

test("finish and cancel map to setStatus 6 and 8 and accept idempotent cancel", async () => {
  const bodies = ["ACCESS_ACTIVATION", "ACCESS_CANCEL", "ACCESS_CANCEL"];
  let i = 0;
  const fetchImpl = mockFetch(() => ({ body: bodies[i++] }));
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  await client.finishActivation("42");
  await client.cancelActivation("42");
  await client.cancelActivation("42");
  assert.equal(fetchImpl.calls[0].url.searchParams.get("status"), "6");
  assert.equal(fetchImpl.calls[1].url.searchParams.get("status"), "8");
  assert.equal(fetchImpl.calls[2].url.searchParams.get("status"), "8");
});

test("catalog and active activation helpers normalize stringified fields", async () => {
  const fetchImpl = mockFetch((url) => {
    const action = url.searchParams.get("action");
    if (action === "getCountries") {
      return { body: { "187": { id: 187, rus: "США", eng: "USA", chn: "美国" }, "2": { id: 2, rus: "Казахстан", eng: "Kazakhstan", chn: "哈萨克斯坦" } } };
    }
    if (action === "getServicesList") {
      return { body: { status: "success", services: [{ code: "TG", name: "Telegram" }, { code: "wa", name: "Whatsapp" }] } };
    }
    if (action === "getActiveActivations") {
      return {
        body: {
          status: "success",
          data: [
            {
              activationId: "2541517119212500009",
              serviceCode: "tg",
              phoneNumber: "79001234567",
              activationCost: "0.2",
              activationStatus: "waiting",
              smsCode: null,
              smsText: null,
              activationTime: "2026-06-13T10:30:45Z",
              countryCode: "2",
              canGetAnotherSms: "true",
            },
          ],
        },
      };
    }
    return { body: {} };
  });
  const client = new BeeSmsClient({ apiKey: API_KEY, fetchImpl });
  const countries = await client.getCountries();
  assert.equal(countries[0].id, 2);
  assert.equal(countries[0].nameZh, "哈萨克斯坦");
  assert.equal(countries[1].id, 187);

  const services = await client.getServicesList();
  assert.deepEqual(services[0], { code: "tg", name: "Telegram" });

  const active = await client.getActiveActivations({ limit: 500 });
  assert.equal(active.length, 1);
  assert.equal(active[0].priceUsd, 0.2);
  assert.equal(active[0].countryCode, 2);
  assert.equal(active[0].canGetAnotherSms, true);
  assert.equal(fetchImpl.calls[2].url.searchParams.get("limit"), "100");
});

test("base URL normalization handles trailing slash and full handler path", async () => {
  const fetchImpl = mockFetch(() => ({ body: "ACCESS_BALANCE:10" }));
  for (const baseUrl of ["https://api.bee-sms.com/", "https://api.bee-sms.com/stubs/handler_api.php", "https://api.bee-sms.com"]) {
    const client = new BeeSmsClient({ apiKey: API_KEY, baseUrl, fetchImpl });
    assert.equal(await client.getBalance(), 10);
  }
  for (const call of fetchImpl.calls) {
    assert.equal(call.url.toString().startsWith("https://api.bee-sms.com/stubs/handler_api.php?"), true);
  }

  assert.throws(() => new BeeSmsClient({ apiKey: API_KEY, baseUrl: "http://insecure.example.com" }), /HTTPS/);
});

test("capability matrix reflects Bee SMS-only constraints", () => {
  assert.deepEqual(BEE_CAPABILITIES.verificationTypes, ["sms"]);
  assert.equal(BEE_CAPABILITIES.replace, false);
  assert.equal(BEE_CAPABILITIES.prolong, false);
  assert.equal(BEE_CAPABILITIES.requestAnotherSms, false);
  assert.equal(BEE_CAPABILITIES.cancelAfterCode, false);
});
