import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { handleBillStudioRequest } from "../.test-build/controllers/bill-studio-controller.js";

const USER = { id: 1, role: "USER" };
const resolveUser = async () => USER;

function env(db, renderer) {
  return { DB: db.binding, BILL_RENDERER_URL: "http://renderer.local", BILL_RENDERER_TOKEN: "t", ...renderer };
}

function req(path, method = "GET", body) {
  return new Request(`https://core.example${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
}

const json = async (response) => ({ status: response.status, ...(await response.json()) });

function seed(db) {
  db.sqlite.exec("INSERT INTO sys_user(id,username,role) VALUES(1,'alice','USER')");
  db.sqlite.exec("INSERT INTO sys_user_points(user_id,balance) VALUES(1,12000)");
}

test("bill-studio templates list is public and exposes 43 templates", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const response = await handleBillStudioRequest(req("/api/bill-studio/templates"), env(db), async () => {
      throw Error("public route must not require auth");
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.templates.length, 43);
    assert.equal(body.data.priceMilli, 5000);
    assert.equal(body.data.freeFirst, true);
  } finally {
    db.sqlite.close();
  }
});

test("first export is free, later exports cost 5 points, idempotent and insufficient balance returns 402", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  const calls = [];
  const renderer = {
    BILL_RENDERER_URL: "http://127.0.0.1:1", // 不可达时经 mock fetch 拦截
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ mime: "application/pdf", pages: 1, base64: "JVBERi0=" });
  };
  try {
    seed(db);
    const e = env(db, renderer);
    const entitlement0 = await json(await handleBillStudioRequest(req("/api/bill-studio/entitlement"), e, resolveUser));
    assert.equal(entitlement0.data.freeAvailable, true);
    assert.equal(entitlement0.data.balance, 12000);

    const first = await json(await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "pdf", bizKey: "key-first-0001", fields: [] }),
      e, resolveUser,
    ));
    assert.equal(first.status, 200);
    assert.equal(first.data.free, true);
    assert.equal(first.data.charged, 0);
    assert.equal(first.data.balance, 12000);
    assert.equal(calls[0].body.watermark, false);
    assert.equal(calls[0].body.format, "pdf");

    // 幂等重放：同一 bizKey 不再扣费
    const replay = await json(await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "pdf", bizKey: "key-first-0001", fields: [] }),
      e, resolveUser,
    ));
    assert.equal(replay.status, 200);
    assert.equal(replay.data.charged, 0);
    assert.equal(replay.data.balance, 12000);

    const second = await json(await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "png", bizKey: "key-second-0002", fields: [] }),
      e, resolveUser,
    ));
    assert.equal(second.status, 200);
    assert.equal(second.data.free, false);
    assert.equal(second.data.charged, 5000);
    assert.equal(second.data.balance, 7000);

    const third = await json(await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "png", bizKey: "key-third-0003", fields: [] }),
      e, resolveUser,
    ));
    assert.equal(third.status, 200);
    assert.equal(third.data.charged, 5000);
    assert.equal(third.data.balance, 2000);

    const blocked = await json(await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "png", bizKey: "key-fourth-0004", fields: [] }),
      e, resolveUser,
    ));
    assert.equal(blocked.status, 402);
    assert.equal(blocked.message, "账户积分不足");
    assert.equal(calls.length, 4); // 402 未触达渲染服务

    const entitlement = await json(await handleBillStudioRequest(req("/api/bill-studio/entitlement"), e, resolveUser));
    assert.equal(entitlement.data.freeAvailable, false);
    assert.equal(entitlement.data.balance, 2000);
  } finally {
    globalThis.fetch = originalFetch;
    db.sqlite.close();
  }
});

test("preview is always watermarked PNG and free; export failure refunds charged points", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  const originalFetch = globalThis.fetch;
  let shouldFail = false;
  globalThis.fetch = async () => {
    if (shouldFail) return Response.json({ error: "boom" }, { status: 500 });
    return Response.json({ mime: "image/png", pages: 1, base64: "iVBORw0=" });
  };
  try {
    seed(db);
    const e = env(db);
    const preview = await json(await handleBillStudioRequest(
      req("/api/bill-studio/preview", "POST", { slug: "de-revolut", fields: [{ idx: 1, value: "X" }] }),
      e, resolveUser,
    ));
    assert.equal(preview.status, 200);
    assert.equal(preview.data.mime, "image/png");

    // 用掉首单免费
    await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "png", bizKey: "refund-key-0001", fields: [] }),
      e, resolveUser,
    );
    shouldFail = true;
    const failed = await json(await handleBillStudioRequest(
      req("/api/bill-studio/export", "POST", { slug: "de-revolut", format: "pdf", bizKey: "refund-key-0002", fields: [] }),
      e, resolveUser,
    ));
    assert.equal(failed.status, 502);
    const balance = db.sqlite.prepare("SELECT balance FROM sys_user_points WHERE user_id=1").get().balance;
    assert.equal(balance, 12000); // 扣 5000 后退款 5000
    const refund = db.sqlite.prepare("SELECT amount,balance_delta FROM points_ledger WHERE biz_key LIKE 'refund:%'").get();
    assert.ok(refund);
    assert.equal(refund.amount, 5000);
    assert.equal(refund.balance_delta, 5000);
  } finally {
    globalThis.fetch = originalFetch;
    db.sqlite.close();
  }
});
