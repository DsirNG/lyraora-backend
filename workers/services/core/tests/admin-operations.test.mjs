import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1AdminOperationsMapper } from "../.test-build/mappers/d1-admin-operations-mapper.js";
import { AdminOperationsService } from "../.test-build/services/admin-operations-service.js";
import {
  handleAdminOperationsRequest,
  operationsQuery,
} from "../.test-build/controllers/admin-operations-controller.js";
const user = { id: 1, role: "ADMIN" };
test("admin deductions are atomic, replayable, audited, and excluded from consumption", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite.exec("INSERT INTO sys_user(id,username,role) VALUES(1,'operator','ADMIN'),(2,'recipient','USER')");
    const mapper = new D1AdminOperationsMapper(db.binding);
    const service = new AdminOperationsService(mapper);
    assert.equal(await service.grant(1,2,10000,"admin-credit-test-01","Support"),"saved");
    assert.equal(await service.grant(1,2,7000,"admin-debit-test-01","Correction","deduct"),"saved");
    assert.equal(await service.grant(1,2,7000,"admin-debit-test-01","Correction","deduct"),"saved");
    assert.equal((await mapper.user(2)).balanceMilli,3000);
    assert.equal(await service.grant(1,2,4000,"admin-debit-test-02","Exceeds balance","deduct"),"insufficient");
    assert.equal(await service.grant(1,2,7000,"admin-debit-test-01","Correction","grant"),"conflict");
    assert.equal((await mapper.user(2)).balanceMilli,3000);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM admin_points_notification").get().n,2);
    const debit = db.sqlite.prepare("SELECT balance_delta,biz_ref,remark FROM points_ledger WHERE biz_type='admin-deduct'").get();
    assert.deepEqual({...debit},{balance_delta:-7000,biz_ref:"admin:1",remark:"Correction"});
    assert.equal((await mapper.overview(operationsQuery(new URL("https://test?days=30")))).consumedMilli,0);
  } finally { db.close(); }
});
const request = (path, body) =>
  new Request("https://core.test" + path, {
    ...(body
      ? {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }
      : {}),
  });
test("admin reports use real Core SQL, exclude accounting movements, and grants are audited/idempotent", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite.exec(
      "INSERT INTO sys_user(id,username,role) VALUES(1,'admin','ADMIN'),(2,'alice','USER'),(3,'bob','USER')",
    );
    const mapper = new D1AdminOperationsMapper(db.binding),
      service = new AdminOperationsService(mapper);
    const grant = {
      amountMilli: 12500,
      requestId: "idempotency-admin-grant-01",
      reason: "Support credit",
    };
    for (let i = 0; i < 2; i++)
      assert.equal(
        (
          await handleAdminOperationsRequest(
            request("/api/admin/users/2/points-grants", grant),
            service,
            async () => user,
          )
        ).status,
        200,
      );
    assert.equal((await mapper.user(2)).balanceMilli, 12500);
    assert.equal(
      db.sqlite.prepare("SELECT COUNT(*) AS n FROM points_ledger").get().n,
      1,
    );
    assert.equal(
      db.sqlite.prepare("SELECT biz_ref FROM points_ledger").get().biz_ref,
      "admin:1",
    );
    assert.equal(
      (
        await handleAdminOperationsRequest(
          request("/api/admin/users/3/points-grants", grant),
          service,
          async () => user,
        )
      ).status,
      409,
    );
    assert.equal((await mapper.user(3)).balanceMilli, 0);
    assert.equal(
      (
        await handleAdminOperationsRequest(
          request("/api/admin/users/2/points-grants", {
            ...grant,
            amountMilli: 1,
          }),
          service,
          async () => user,
        )
      ).status,
      409,
    );
    db.sqlite.exec(
      "INSERT INTO points_ledger(user_id,biz_type,biz_key,amount,balance_after,balance_delta,input_tokens,output_tokens) VALUES(2,'agent','use-1',500,12000,-500,100,50)",
    );
    const q = operationsQuery(new URL("https://core.test?days=7"));
    const summary = await mapper.overview(q);
    assert.equal(summary.totalUsers, 3);
    assert.equal(summary.calls, 1);
    assert.equal(summary.consumedMilli, 500);
    assert.equal(summary.billedUsers, 1);
    assert.equal(summary.inputTokens, 100);
    const ledger = await mapper.ledger({ ...q, userId: 2 });
    assert.equal(ledger.total, 2);
    assert.equal(ledger.records[0].amount, 500);
    const response = await handleAdminOperationsRequest(
      request("/api/admin/operations/overview?days=7"),
      service,
      async () => user,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const json = await response.text();
    assert.equal(json.includes("password"), false);
  } finally {
    db.close();
  }
});
test("admin operation authorization precedes data access and rejects malformed parameters and grant payloads", async () => {
  const forbiddenService = new Proxy(
    {},
    {
      get() {
        throw new Error("must not access repository");
      },
    },
  );
  for (const path of [
    "/api/admin/operations/overview",
    "/api/admin/operations/ledger",
    "/api/admin/users/2/overview",
    "/api/admin/users/2/points-grants",
  ]) {
    const r = request(path, path.endsWith("points-grants") ? {} : undefined);
    assert.equal(
      (
        await handleAdminOperationsRequest(r, forbiddenService, async () => ({
          id: 2,
          role: "USER",
        }))
      ).status,
      403,
    );
    assert.equal(
      (
        await handleAdminOperationsRequest(
          r,
          forbiddenService,
          async () => new Response(null, { status: 401 }),
        )
      ).status,
      401,
    );
  }
  for (const query of [
    "days=2",
    "days=-1",
    "page=NaN",
    "size=101",
    "userId=0",
    "page=9999999999999999",
  ]) {
    assert.equal(
      operationsQuery(new URL("https://core.test?" + query)).status,
      400,
    );
  }
  const valid = {
    amountMilli: 1000,
    requestId: "admin-grant-test-01",
    reason: "Reason",
  };
  for (const invalid of [
    { amountMilli: 0 },
    { amountMilli: 0.5 },
    { amountMilli: 1000000001 },
    { requestId: "bad" },
    { reason: " " },
  ])
    assert.equal(
      (
        await handleAdminOperationsRequest(
          request("/api/admin/users/2/points-grants", { ...valid, ...invalid }),
          forbiddenService,
          async () => user,
        )
      ).status,
      400,
    );
  const q = operationsQuery(
    new URL("https://core.test?days=1"),
    new Date("2026-11-16T23:00:00Z"),
  );
  assert.equal(q.start, "2026-11-16T00:00:00.000Z");
  assert.equal(q.end, "2026-11-17T00:00:00.000Z");
});

test("admin subscription grant updates tier and expiry without granting subscription points", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());
  db.sqlite.exec(`
    INSERT INTO sys_user(id, username, role, status, tier) VALUES (1, 'admin', 'ADMIN', 1, 'FREE'), (2, 'alice', 'USER', 1, 'FREE');
    INSERT INTO sys_user_points(user_id, balance) VALUES (2, 0);
  `);
  const service = new AdminOperationsService(new D1AdminOperationsMapper(db.binding));
  const admin = { id: 1, role: "ADMIN" };
  const postSub = (body) =>
    handleAdminOperationsRequest(
      request("/api/admin/users/2/subscription-grants", body),
      service,
      async () => admin,
    );

  // Invalid payloads rejected
  assert.equal((await postSub({ tier: "FREE", durationDays: 30, reason: "test", requestId: "sub-grant-test-0001" })).status, 400);
  assert.equal((await postSub({ tier: "PRO", durationDays: 0, reason: "test", requestId: "sub-grant-test-0001" })).status, 400);

  // Grant PRO for 30 days
  const payload = { tier: "PRO", durationDays: 30, reason: "Partner trial", requestId: "sub-grant-test-0001" };
  const first = await postSub(payload);
  assert.equal(first.status, 200);
  const firstData = (await first.json()).data;
  assert.equal(firstData.tier, "PRO");
  assert.ok(firstData.tierExpiresAt);
  // Strictly zero points granted
  assert.equal(firstData.balanceMilli, 0);
  assert.equal(firstData.subscriptionMilli, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM subscription_points_lot").get().n, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM points_ledger").get().n, 0);

  // Exact replay is idempotent (does not extend twice)
  const replay = await postSub(payload);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).data.tierExpiresAt, firstData.tierExpiresAt);

  // Same requestId with different payload returns 409 conflict
  const conflict = await postSub({ ...payload, durationDays: 60 });
  assert.equal(conflict.status, 409);
});
