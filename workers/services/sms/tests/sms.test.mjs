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
    CORE_SERVICE_URL: "https://core.internal",
    CORE_SERVICE_TOKEN: TOKEN,
    CORE_SERVICE: { fetch: async () => json({code:200}) },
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
      body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 2 },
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
        assert.deepEqual(payload, { maxPrice: 2, service: "tg", country: 2, amount: 1 });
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
        body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 2 },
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
        body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 2 },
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
        body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 2 },
      }), env);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).message, "暂无可用号码");
    });

    await withFetch(() => json({ data: [{
      id: "3003", status: 4, phone: 687953173, service: "tg", country: 185, price: 0.4,
    }] }), async () => {
      const bought = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 185 },
      }), env);
      assert.equal(bought.status, 200);
      assert.equal((await bought.json()).data.data[0].phone, "687953173");
    });

    await withFetch((url, init) => {
      if (url === "https://hero-sms.com/api/v1/activations/3003" && init.method === "DELETE") {
        return json({ title: "EARLY_CANCEL_DENIED", details: "Cancel allowed after 2 minutes" }, 409);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }, async () => {
      const response = await worker.fetch(userRequest("/api/sms/activations/3003", { method: "DELETE" }), env);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).message, "取号满 2 分钟后才可取消");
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
        body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 2, duration: 24 },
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
        body: { requestId: crypto.randomUUID(), duration: 24 },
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
        body: { requestId: crypto.randomUUID(), maxPrice: 2, service: "tg", country: 2 },
      }), env);
      assert.equal(missing.status, 400);
      assert.equal((await missing.json()).message, "用户参数非法");

      const bought = await worker.fetch(internalRequest("/internal/sms/activations", {
        method: "POST",
        body: { requestId: crypto.randomUUID(), maxPrice: 2, userId: 9, service: "tg", country: 2 },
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

test("points cap, replay, cancellation and lost refund acknowledgement", async t => {
  const payments=[];
  let offline=false;
  const env=makeEnvironment({CORE_SERVICE:{fetch:async request=>{
    const body=await request.json();
    payments.push(body);
    return offline ? json({},503) : json({code:200});
  }}});
  t.after(()=>closeEnvironment(env));
  const body={service:"tg",country:2,requestId:"unique-0001",maxPrice:1};
  const buy=()=>worker.fetch(userRequest("/api/sms/activations",{method:"POST",body}),env);
  const cancel=()=>worker.fetch(userRequest("/api/sms/activations/123",{method:"DELETE"}),env);
  await withFetch((url,init)=>init.method==="DELETE" ? json({}) : json({data:[{id:"123",price:0.5}]}),async calls=>{
    assert.equal((await (await buy()).json()).data.data[0].costMilli,35000);
    assert.equal((await buy()).status,200);
    assert.equal(calls.length,1);
    body.country=3;
    assert.equal((await buy()).status,409);
    assert.deepEqual(payments.map(p=>[p.amount,p.refund]),[[70000,null],[70000,35000]]);
    offline=true;
    assert.equal((await cancel()).status,503);
    offline=false;
    assert.equal((await cancel()).status,200);
    assert.equal((await cancel()).status,200);
    assert.equal(calls.length,2);
    assert.deepEqual(payments.map(p=>p.refund),[null,35000,70000,70000]);
    assert.equal(new Set(payments.map(p=>p.key)).size,1);
  });
});

test("insufficient points skip provider, explicit refusal releases points, timeout never rebuys",async t=>{
  let status=402;
  const payments=[];
  const env=makeEnvironment({CORE_SERVICE:{fetch:async request=>{
    payments.push(await request.json());
    return json({code:status},status);
  }}});
  t.after(()=>closeEnvironment(env));
  const buy=requestId=>worker.fetch(userRequest("/api/sms/activations",{method:"POST",
    body:{service:"tg",country:2,requestId,maxPrice:0.00671}}),env);
  await withFetch(()=>json({title:"NO_NUMBERS"},404),async calls=>{
    assert.equal((await buy("declined-1")).status,402);
    assert.equal(calls.length,0);
    status=200;
    assert.equal((await buy("declined-2")).status,404);
    assert.equal(payments.at(-1).refund,470);
  });
  await withFetch(()=>{throw new Error("timeout")},async calls=>{
    assert.equal((await buy("uncertain")).status,503);
    assert.equal((await buy("uncertain")).status,409);
    assert.equal(calls.length,1);
    assert.equal(payments.at(-1).refund,null);
  });
});

test("a failed local write cancels the upstream order before refunding", async t=>{
  const events=[];
  const env=makeEnvironment({CORE_SERVICE:{fetch: async request=>{
    events.push((await request.json()).refund);
    return json({code:200});
  }}});
  t.after(()=>closeEnvironment(env));
  env.__db.sqlite.exec("CREATE TRIGGER fail_write BEFORE INSERT ON sms_activation BEGIN SELECT RAISE(ABORT,'test'); END");
  await withFetch((url,init)=>{
    events.push(init.method);
    return init.method==="POST" ? json({data:[{id:"667",price:0.2}]}) : json({});
  },async()=>{
    const response=await worker.fetch(userRequest("/api/sms/activations",{method:"POST",
      body:{service:"tg",country:2,requestId:"local-failure",maxPrice:0.2}}),env);
    assert.equal(response.status,503);
    assert.deepEqual(events,[null,"POST","DELETE",14000]);
  });
});

test("stale pre-debit is released by recovery, ambiguous purchase is retained",async t=>{
  const payments=[];
  const env=makeEnvironment({CORE_SERVICE:{fetch: async request=>{
    payments.push(await request.json());
    return json({code:200});
  }}});
  t.after(()=>closeEnvironment(env));
  env.__db.sqlite.exec(`INSERT INTO sms_charge(key,user_id,request_id,operation,fingerprint,amount,state,created_at)
      VALUES('a',7,'first','buy','a',7000,'NEW','2020-01-01'),('b',7,'second','buy','b',7000,'CALLING','2020-01-01')`);
  const {PointsMapper}=await import("../.test-build/mappers/sms-billing.js");
  const mapper=new PointsMapper(env);
  await mapper.recover();
  await mapper.recover();
  assert.deepEqual(payments,[{userId:7,key:"a",amount:7000,refund:7000}]);
});

test("cancel after reactivation refunds only the new activation",async t=>{
  const payments=[];
  const env=makeEnvironment({CORE_SERVICE:{fetch:async request=>{
    payments.push(await request.json());
    return json({code:200});
  }}});
  t.after(()=>closeEnvironment(env));
  const post=(suffix,body)=>worker.fetch(userRequest("/api/sms/activations"+suffix,{method:"POST",body}),env);
  await withFetch((url,init)=>{
    if(url.endsWith("/options"))return json({data:{options:[{duration:24,price:0.2}]}});
    if(url.includes("handler_api"))return text("STATUS_WAIT_CODE");
    if(url.endsWith("/activations"))return json({data:[{id:"123",price:0.5}]});
    return json({});
  },async()=>{
    assert.equal((await post("",{service:"tg",country:2,requestId:"buy-first",maxPrice:0.5})).status,200);
    assert.equal((await post("/123/cancel")).status,200);
    assert.equal((await post("/123/reactivate",{duration:24,requestId:"renew-first"})).status,200);
    assert.equal((await post("/123/cancel")).status,200);
    assert.deepEqual(payments.map(p=>p.refund),[null,35000,null,14000]);
    assert.equal(payments[2].key,payments[3].key);
    assert.notEqual(payments[0].key,payments[2].key);
  });
});

function beeEnv(extra = {}, coreFetch) {
  const payments = [];
  return makeEnvironment({
    HERO_SMS_API_KEY: "hero-key",
    HERO_SMS_BASE_URL: "https://hero-sms.example",
    BEE_SMS_ENABLED: "true",
    BEE_SMS_API_KEY: "bee-key",
    BEE_SMS_BASE_URL: "https://api.bee-sms.com",
    ...extra,
    CORE_SERVICE: coreFetch
      ? { fetch: coreFetch }
      : {
          fetch: async (request) => {
            payments.push(await request.json());
            return json({ code: 200 });
          },
        },
  });
}

function isBeeUrl(url) {
  return url.startsWith("https://api.bee-sms.com/stubs/handler_api.php");
}

test("provider config lists both providers and disabled Bee rejects only Bee buys", async () => {
  const env = makeEnvironment({ HERO_SMS_ENABLED: "true" });
  try {
    const cfg = (await (await worker.fetch(userRequest("/api/sms/config"), env)).json()).data;
    assert.equal(cfg.enabled, true);
    assert.deepEqual(cfg.providers.map((item) => [item.id, item.enabled]), [["herosms", true], ["bee", false]]);

    const buyBee = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: crypto.randomUUID(), maxPrice: 1, service: "tg", country: 187 },
    }), env);
    assert.equal(buyBee.status, 503);
    assert.equal((await buyBee.json()).message, "Bee 线路未启用");
  } finally {
    closeEnvironment(env);
  }
});

test("Bee buy, poll, namespace isolation and capability restrictions", async (t) => {
  const env = beeEnv();
  t.after(() => closeEnvironment(env));
  await withFetch((url) => {
    assert.ok(isBeeUrl(url), `unexpected upstream: ${url}`);
    const u = new URL(url);
    const action = u.searchParams.get("action");
    assert.equal(u.searchParams.get("api_key"), "bee-key");
    if (action === "getNumberV2") {
      assert.equal(u.searchParams.get("maxPrice"), "1");
      assert.equal(u.searchParams.get("operator"), null);
      return json({
        activationId: "2541517119212500009",
        phoneNumber: "5139357073",
        activationCost: 0.5,
        currency: 840,
        countryCode: 187,
        countryPhoneCode: 1,
        canGetAnotherSms: true,
        activationTime: "2026-12-24T10:00:00Z",
        activationEndTime: "2026-12-24T10:20:00Z",
      });
    }
    if (action === "getStatus") return text("STATUS_OK:778899");
    if (action === "getStatusV2") {
      return json({ verificationType: 0, sms: { code: "778899", text: "Your Bee code is 778899", dateTime: "2026-12-24T10:01:00Z" }, call: null });
    }
    throw new Error(`Unexpected Bee action: ${action}`);
  }, async () => {
    const buy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: crypto.randomUUID(), maxPrice: 1, service: "tg", country: 187 },
    }), env);
    assert.equal(buy.status, 200);
    const bought = (await buy.json()).data.data[0];
    assert.equal(bought.id, "bee_2541517119212500009");
    assert.equal(bought.provider, "bee");
    assert.equal(bought.phone, "5139357073");
    assert.equal(bought.costMilli, 35000);
    assert.equal(bought.expiresAt, "2026-12-24T10:20:00Z");

    const foreign = await worker.fetch(userRequest(`/api/sms/activations/${bought.id}`, { userId: 99 }), env);
    assert.equal(foreign.status, 404);

    const polled = await worker.fetch(userRequest(`/api/sms/activations/${bought.id}`), env);
    const record = (await polled.json()).data;
    assert.equal(record.status, 6);
    assert.equal(record.smsCode, "778899");
    assert.equal(record.smsText, "Your Bee code is 778899");

    for (const action of ["replace", "reactivate", "prolong"]) {
      const res = await worker.fetch(userRequest(`/api/sms/activations/${bought.id}/${action}`, {
        method: "POST",
        body: { requestId: crypto.randomUUID(), duration: 24 },
      }), env);
      assert.equal(res.status, 422, action);
    }

    const cancelAfterCode = await worker.fetch(userRequest(`/api/sms/activations/${bought.id}/cancel`, { method: "POST" }), env);
    assert.equal(cancelAfterCode.status, 409);

    const voiceBuy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: crypto.randomUUID(), maxPrice: 1, service: "tg", country: 187, verificationType: "call" },
    }), env);
    assert.equal(voiceBuy.status, 422);

    const rentBuy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: crypto.randomUUID(), maxPrice: 5, service: "tg", country: 187, duration: 24 },
    }), env);
    assert.equal(rentBuy.status, 422);
  });
});

test("Bee NO_NUMBERS at HTTP 200 refunds points while SERVER_ERROR retains pre-debit for review", async (t) => {
  const env = beeEnv();
  t.after(() => closeEnvironment(env));
  const payments = [];
  env.CORE_SERVICE = {
    fetch: async (request) => {
      payments.push(await request.json());
      return json({ code: 200 });
    },
  };

  await withFetch((url) => {
    assert.ok(isBeeUrl(url));
    return json({ title: "NO_NUMBERS", details: "no numbers available", info: {} }, 200);
  }, async () => {
    const res = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: "bee-nostock-1", maxPrice: 1, service: "tg", country: 187 },
    }), env);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).message, "暂无可用号码");
    assert.deepEqual(payments.map((p) => [p.amount, p.refund]), [[70000, null], [70000, 70000]]);
  });

  payments.length = 0;
  await withFetch((url) => {
    assert.ok(isBeeUrl(url));
    return text("SERVER_ERROR", 200);
  }, async () => {
    const res = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: "bee-server-err", maxPrice: 1, service: "tg", country: 187 },
    }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).message, "上游结果待核对，请勿重复下单");
    assert.deepEqual(payments.map((p) => [p.amount, p.refund]), [[70000, null]]);
  });
});

test("Bee pre-code cancel calls setStatus 8 and refunds, plus markup pricing settles difference", async (t) => {
  const payments = [];
  const env = beeEnv({ SMS_PRICE_MARKUP_PERCENT: "10" }, async (request) => {
    payments.push(await request.json());
    return json({ code: 200 });
  });
  t.after(() => closeEnvironment(env));
  let cancels = 0;
  await withFetch((url) => {
    const u = new URL(url);
    const action = u.searchParams.get("action");
    if (action === "getNumberV2") {
      return json({
        activationId: String(2541517119212500000n + BigInt(cancels + 10)),
        phoneNumber: "14155550001",
        activationCost: 0.5,
        currency: 840,
        countryCode: 187,
        countryPhoneCode: 1,
      });
    }
    if (action === "setStatus") {
      assert.equal(u.searchParams.get("status"), "8");
      cancels += 1;
      return text("ACCESS_CANCEL");
    }
    throw new Error(`Unexpected Bee action: ${action}`);
  }, async () => {
    // Markup 10%: pre-debit 0.5 USD * 70 * 1.1 = 38.5 points = 38500 milli; actual 0.5 USD -> 38500 milli cost, 0 diff.
    const buy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "bee", requestId: "bee-cancel-refund", maxPrice: 0.5, service: "tg", country: 187 },
    }), env);
    assert.equal(buy.status, 200);
    const rec = (await buy.json()).data.data[0];
    assert.equal(rec.costMilli, 38500);
    const path = `/api/sms/activations/${rec.id}`;
    assert.equal((await worker.fetch(userRequest(path, { method: "DELETE" }), env)).status, 409);
    assert.equal((await worker.fetch(userRequest(path + "/finish", { method: "POST" }), env)).status, 409);
    assert.equal(cancels, 0);
    await env.DB.prepare("UPDATE sms_activation SET created_at=? WHERE id=?")
      .bind(new Date(Date.now() - 31000).toISOString(), rec.id).run();

    const cancel = await worker.fetch(userRequest(`/api/sms/activations/${rec.id}`, { method: "DELETE" }), env);
    assert.equal(cancel.status, 200);
    assert.equal(cancels, 1);
    assert.deepEqual(payments.map((p) => p.refund), [null, 38500]);

    // Higher maxPrice than actual: difference is refunded on settlement.
    payments.length = 0;
    await withFetch((url) => json({
      activationId: "2541517119212599999",
      phoneNumber: "14155550002",
      activationCost: 0.2,
      currency: 840,
      countryCode: 187,
    }), async () => {
      const r = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { provider: "bee", requestId: "bee-markup-diff", maxPrice: 1, service: "tg", country: 187 },
      }), env);
      assert.equal(r.status, 200);
      const item = (await r.json()).data.data[0];
      assert.equal(item.costMilli, 15400); // 0.2 * 70 * 1.1 = 15.4 points
      assert.deepEqual(payments.map((p) => [p.amount, p.refund]), [[77000, null], [77000, 61600]]);
    });
  });
});

test("Bee offers, countries and admin provider test endpoints", async (t) => {
  const env = beeEnv();
  t.after(() => closeEnvironment(env));
  await withFetch((url) => {
    assert.ok(isBeeUrl(url), `unexpected non-Bee URL: ${url}`);
    const u = new URL(url);
    const action = u.searchParams.get("action");
    if (action === "getPrices") {
      assert.equal(u.searchParams.get("country"), "187");
      return json({
        "187": {
          tg: { cost: 0.2, count: 1500, physicalCount: 1500 },
          wa: { cost: 0.5, count: 20, physicalCount: 20 },
        },
      });
    }
    if (action === "getCountries") {
      return json({ "187": { id: 187, eng: "USA", chn: "美国（物理)" } });
    }
    if (action === "getBalance") {
      assert.equal(u.searchParams.get("api_key"), "bee-key");
      return text("ACCESS_BALANCE:56.32");
    }
    throw new Error(`Unexpected action: ${action}`);
  }, async () => {
    const offers = await worker.fetch(
      userRequest("/api/sms/offers?provider=bee&services=tg&countries=187"),
      env,
    );
    assert.equal(offers.status, 200);
    const offersData = (await offers.json()).data.data;
    assert.deepEqual(offersData, [{ service: "tg", country: 187, price: 0.2, count: 1500 }]);

    const countries = await worker.fetch(userRequest("/api/sms/countries?provider=bee"), env);
    assert.equal(countries.status, 200);
    assert.deepEqual((await countries.json()).data.data, [{ id: 187, name: "美国（物理)", nameEn: "USA" }]);

    const forbidden = await worker.fetch(userRequest("/api/admin/sms/provider-test", {
      method: "POST",
      body: { provider: "bee" },
    }), env);
    assert.equal(forbidden.status, 403);

    const adminReq = (provider) =>
      new Request("https://sms.internal/api/admin/sms/provider-test", {
        method: "POST",
        headers: {
          "x-dinqor-service-token": TOKEN,
          "x-user-id": "1",
          "x-user-role": "ADMIN",
          "content-type": "application/json",
        },
        body: JSON.stringify({ provider }),
      });
    const tested = await worker.fetch(adminReq("bee"), env);
    assert.equal(tested.status, 200);
    assert.deepEqual((await tested.json()).data, { provider: "bee", ok: true, balanceUsd: 56.32 });
  });
});


test("HeroSMS baseUrl tolerates /api/v1 or handler path suffixes for both REST and legacy calls", async () => {
  for (const suffix of ["/api/v1", "/stubs/handler_api.php", ""]) {
    const env = makeEnvironment({ HERO_SMS_BASE_URL: `https://hero-sms.example${suffix}` });
    try {
      await withFetch((url, init) => {
      if (url === "https://hero-sms.example/api/v1/activations" && (init.method ?? "GET") === "POST") {
        return json({ data: [{ id: "9001", status: 4, phone: "79990001", service: "tg", country: 2, price: 0.2 }] });
      }
      if (url.startsWith("https://hero-sms.example/stubs/handler_api.php?")) {
        return text("STATUS_OK:556677");
      }
      throw new Error(`Unexpected URL for baseUrl suffix ${suffix}: ${url}`);
    }, async () => {
      const buy = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST",
        body: { requestId: crypto.randomUUID(), maxPrice: 1, service: "tg", country: 2 },
      }), env);
      assert.equal(buy.status, 200);
      const polled = await worker.fetch(userRequest("/api/sms/activations/9001"), env);
      assert.equal(polled.status, 200);
      assert.equal((await polled.json()).data.smsCode, "556677");
      });
    } finally {
      closeEnvironment(env);
    }
  }
});

test("provider directories, legacy Bee OpenAI quotes and purchases use the native service code", async (t) => {
  const env = beeEnv();
  t.after(() => closeEnvironment(env));
  const bee = { code: "openai", name: "OpenAI/ChatGPT" };
  const hero = { code: "dr", name: "OpenAI" };
  let supported = true;
  await withFetch((url) => {
    const q = new URL(url).searchParams;
    if (q.get("action") === "getCountries") return json({ 41: { eng: "Cameroon" } });
    if (q.get("action") === "getServicesList") {
      const services = isBeeUrl(url) ? (supported ? [bee, { code: "m2w", name: "Mail2World" }] : []) : [hero];
      return json({ status: "success", services });
    }
    assert.equal(q.get("service"), "openai");
    if (q.get("action") === "getPrices") return json({ 187: { openai: { cost: 0.2, count: 8 } } });
    assert.equal(q.get("action"), "getNumberV2");
    return json({ activationId: "123", phoneNumber: "5550100", activationCost: 0.2, currency: 840, countryCode: 187 });
  }, async () => {
    const get = (path) => worker.fetch(userRequest("/api/sms/" + path), env);
    assert.equal((await worker.fetch(userRequest("/api/sms/services", { userId: null }), env)).status, 401);
    assert.equal((await (await get("countries?provider=herosms")).json()).data.data[0].id, 41);
    assert.deepEqual((await (await get("services?provider=herosms")).json()).data.data, [hero]);
    assert.deepEqual((await (await get("services?provider=bee")).json()).data.data, [bee, { code: "m2w", name: "Mail2World" }]);
    for (const code of ["dr", "openai"]) {
      const response = await get("offers?verificationType=sms&provider=bee&services=" + code);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data.data, [{ country: 187, service: "openai", price: 0.2, count: 8 }]);
    }
    assert.equal((await get("offers?provider=herosms&services=openai")).status, 400);
    assert.equal((await get("offers?provider=bee&services=a%26b")).status, 400);
    const buy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST", body: { provider: "bee", requestId: crypto.randomUUID(), maxPrice: 0.2, service: "openai", country: 187 },
    }), env);
    assert.equal(buy.status, 200);
    assert.equal((await buy.json()).data.data[0].service, "openai");
    supported = false;
    assert.deepEqual((await (await get("offers?provider=bee&services=dr")).json()).data.data, []);
  });
});

for (const provider of ["bee", "herosms"]) {
  test(provider + " background expiry refunds exactly once after provider confirmation", async t => {
    const refunds = [];
    const env = beeEnv({}, async request => {
      refunds.push((await request.json()).refund);
      return json({ code: 200 });
    });
    t.after(() => closeEnvironment(env));
    const expiredAt = new Date(Date.now() - 60000).toISOString();
    // The settings fixture only wraps fetch. Run cron with the same persisted admin settings.
    const cron = workerWithAdminSettings({ fetch: (_, resolved) => rawWorker.scheduled({}, resolved) }, "sms");
    let confirmed = false;
    await withFetch(url => {
      const action = new URL(url).searchParams.get("action");
      if (action === "getStatus") return text(confirmed ? "STATUS_CANCEL" : "STATUS_WAIT_CODE");
      if (action === "getNumberV2") return json({
        activationId: "2541517119212500042", phoneNumber: "14155550001", activationCost: 0.5,
        currency: 840, countryCode: 187, countryPhoneCode: 1, activationEndTime: expiredAt,
      });
      return json({data: [{ id: "123", phone: "14155550001", price: 0.5, status: 4, expiredAt }]});
    }, async () => {
      const response = await worker.fetch(userRequest("/api/sms/activations", {
        method: "POST", body: { provider, requestId: "expiry-" + provider, maxPrice: 0.5, service: "tg", country: 187 },
      }), env);
      assert.equal(response.status, 200);
      const order = (await response.json()).data.data[0];
      assert.equal(order.expiresAt, expiredAt);
      await cron.fetch(null, env);
      assert.deepEqual(refunds, [null]);
      confirmed = true;
      await env.DB.prepare("UPDATE sms_activation SET next_check=NULL WHERE id=?").bind(order.id).run();
      await cron.fetch(null, env);
      await cron.fetch(null, env);
      assert.deepEqual(refunds, [null, order.costMilli]);
    });
  });
}

test("WRONG_MAX_PRICE surfaces minimum price in message and data while refunding pre-auth", async (t) => {
  const refunds = [];
  const env = beeEnv({ SMS_PRICE_MARKUP_PERCENT: "10" }, async (request) => {
    refunds.push((await request.json()).refund);
    return json({ code: 200 });
  });
  t.after(() => closeEnvironment(env));
  await withFetch(() =>
    json({ code: "WRONG_MAX_PRICE", message: "Maximum price is too low", minPrice: 1.85 }, 422),
  async () => {
    const response = await worker.fetch(
      userRequest("/api/sms/activations", {
        method: "POST",
        body: { provider: "herosms", requestId: "wrong-max-price-1", maxPrice: 1.5, service: "wa", country: 187 },
      }),
      env,
    );
    assert.equal(response.status, 422);
    const payload = await response.json();
    assert.equal(payload.code, 422);
    assert.match(payload.message, /142\.45/);
    assert.deepEqual(payload.data, {
      code: "WRONG_MAX_PRICE",
      minPriceUsd: 1.85,
      minPricePoints: 142.45,
    });
    assert.equal(refunds.length, 2);
    assert.equal(refunds[0], null);
    assert.ok(refunds[1] > 0);
  });
});

test("HeroSMS resend requests another SMS within window without refunding and receives next code", async (t) => {
  const refunds = [];
  const env = beeEnv({}, async (request) => {
    refunds.push((await request.json()).refund);
    return json({ code: 200 });
  });
  t.after(() => closeEnvironment(env));
  let smsCode = "111222";
  const calls = [];
  await withFetch((url) => {
    const parsed = new URL(url);
    const action = parsed.searchParams.get("action");
    if (action === "getStatus") return text(`STATUS_OK:${smsCode}`);
    if (action === "setStatus") {
      calls.push({ id: parsed.searchParams.get("id"), status: parsed.searchParams.get("status") });
      smsCode = "333444";
      return text("ACCESS_RETRY_GET");
    }
    return json({
      data: [{
        id: "hero-multi-1",
        phone: "14155550199",
        price: 1.5,
        status: 4,
        expiredAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      }],
    });
  }, async () => {
    const buy = await worker.fetch(userRequest("/api/sms/activations", {
      method: "POST",
      body: { provider: "herosms", requestId: "multi-sms-1", maxPrice: 1.5, service: "wa", country: 187 },
    }), env);
    assert.equal(buy.status, 200);
    const firstPoll = await worker.fetch(userRequest("/api/sms/activations/hero-multi-1?refresh=true"), env);
    assert.equal((await firstPoll.json()).data.smsCode, "111222");

    const resend = await worker.fetch(userRequest("/api/sms/activations/hero-multi-1/resend", { method: "POST" }), env);
    assert.equal(resend.status, 200);
    const reopened = (await resend.json()).data;
    assert.equal(reopened.status, 3);
    assert.equal(reopened.providerStatus, "STATUS_WAIT_RESEND");
    assert.deepEqual(calls, [{ id: "hero-multi-1", status: "3" }]);

    // Cannot cancel/refund once first SMS was received even while waiting for resend
    const cancel = await worker.fetch(userRequest("/api/sms/activations/hero-multi-1/cancel", { method: "POST" }), env);
    assert.equal(cancel.status, 409);

    const secondPoll = await worker.fetch(userRequest("/api/sms/activations/hero-multi-1?refresh=true"), env);
    const updated = (await secondPoll.json()).data;
    assert.equal(updated.status, 6);
    assert.equal(updated.smsCode, "333444");
    assert.deepEqual(refunds, [null]);
  });
});
