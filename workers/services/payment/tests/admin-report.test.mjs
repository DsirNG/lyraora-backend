import assert from "node:assert/strict";
import test from "node:test";
import { adminReportQuery } from "@dinqor/worker-runtime";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1AdminReportMapper } from "../.test-build/mappers/d1-admin-report-mapper.js";
import { AdminReportService } from "../.test-build/services/admin-report-service.js";
import { handleAdminReportRequest } from "../.test-build/controllers/admin-report-controller.js";
test("operational metadata is paginated and filtered without disclosing private content", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite
      .exec(`INSERT INTO virtual_pay_order(out_trade_no,user_id,openid,product_id,tier,goods_price,quantity,duration_days,status) VALUES('wx-1',2,'PRIVATE-OPENID','PRO','PRO',500,1,30,'DELIVERED');
 INSERT INTO alipay_web_order(out_trade_no,user_id,idempotency_key,product_id,tier,price_cents,duration_days,app_id,seller_id,environment,status) VALUES('ali-1',2,'a','PRO','PRO',1000,30,'PRIVATE-APP','PRIVATE-SELLER','production','DELIVERED'),('ali-2',3,'b','PRO','PRO',9000,30,'x','y','sandbox','DELIVERED')`);
    const mapper = new D1AdminReportMapper(db.binding),
      q = adminReportQuery(new URL("https://test?days=30"));
    const all = await mapper.report(q);
    assert.equal(all.total, 2);
    assert.equal(all.summary.paidCents, 1500);
    const filtered = await mapper.report({
      ...q,
      userId: 2,
      size: 1,
      offset: 0,
    });
    assert.equal(filtered.total, 2);
    assert.equal(filtered.records.length, 1);
    assert.equal(filtered.records[0].userId, 2);
    assert.equal(JSON.stringify(all).includes("PRIVATE"), false);
    const service = new AdminReportService(mapper),
      req = () => new Request("https://test/api/admin/operations/payment");
    assert.equal((await handleAdminReportRequest(req(), service)).status, 401);
    assert.equal(
      (
        await handleAdminReportRequest(
          new Request(req(), {
            headers: { "x-user-id": "2", "x-user-role": "USER" },
          }),
          service,
        )
      ).status,
      403,
    );
    const response = await handleAdminReportRequest(
      new Request(req(), {
        headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
      }),
      service,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    db.close();
  }
});
