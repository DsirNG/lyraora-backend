import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import worker from "../.test-build/index.js";

test("service authentication, concurrent debit, partial and stale refund, lot preservation", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());
  db.sqlite.exec(`
    INSERT INTO sys_user(id,username) VALUES(1,'one'),(2,'two');
    INSERT INTO sys_user_points(user_id,balance) VALUES(1,70000),(2,0);
    INSERT INTO subscription_points_lot(event_key,user_id,remaining,expires_at) VALUES('sub',1,30000,'2099-01-01');
    INSERT INTO purchased_points_lot(event_key,user_id,original,remaining) VALUES('paid',1,30000,30000);
  `);
  const key = "sms:" + crypto.randomUUID();
  const token = "a".repeat(64);
  const send = async (refund = null, userId = 1, id = key, auth = token) =>
    (
      await worker.fetch(
        new Request("https://core.internal/internal/v1/sms/points", {
          method: "POST",
          headers: { "content-type": "application/json", "x-dinqor-service-token": auth },
          body: JSON.stringify({ userId, key: id, amount: 70000, refund }),
        }),
        { DB: db.binding, INTERNAL_SERVICE_TOKEN: token },
      )
    ).status;
  const balances = () =>
    Object.values(
      db.sqlite
        .prepare(
          `SELECT balance,
    (SELECT remaining FROM subscription_points_lot) sub,(SELECT remaining FROM purchased_points_lot) paid
    FROM sys_user_points WHERE user_id=1`,
        )
        .get(),
    );
  assert.notEqual(await send(null, 1, key, "wrong"), 200);
  assert.deepEqual(await Promise.all([send(), send()]), [200, 200]);
  assert.deepEqual(balances(), [0, 0, 0]);
  assert.equal(await send(null, 1, "sms:" + crypto.randomUUID()), 402);
  assert.equal(await send(70000, 2), 409);
  assert.equal(await send(70001), 400);
  assert.equal(await send(35000), 200);
  assert.deepEqual(balances(), [35000, 0, 25000]);
  assert.equal(await send(70000), 200);
  assert.equal(await send(35000), 200);
  assert.equal(await send(70000), 200);
  assert.deepEqual(balances(), [70000, 30000, 30000]);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM points_ledger").get().n, 3);
  const stale = "sms:" + crypto.randomUUID();
  assert.equal(await send(70000, 1, stale), 200);
  assert.equal(await send(null, 1, stale), 402);
  assert.deepEqual(balances(), [70000, 30000, 30000]);
  const next = "sms:" + crypto.randomUUID();
  assert.equal(await send(null, 1, next), 200);
  db.sqlite.exec("UPDATE subscription_points_lot SET expires_at='2000-01-01'");
  assert.equal(await send(70000, 1, next), 200);
  assert.deepEqual(balances(), [40000, 0, 30000]);
});
