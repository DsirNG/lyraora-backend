import assert from "node:assert/strict";
import test from "node:test";
import { signJwtToken } from "../.test-build/auth.js";
import { SystemLogService } from "../.test-build/services/system-log-service.js";
import { handleSystemLogAdminRequest } from "../.test-build/controllers/system-log-controller.js";

function createInMemoryRepository() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async ingest(entries) {
      for (const entry of entries) {
        rows.unshift({ id: nextId++, ...entry });
      }
    },
    async list(query) {
      let filtered = rows.filter((row) => row.occurredAt >= query.sinceIso);
      const summary = {
        total: filtered.length,
        errorCount: filtered.filter((r) => r.status >= 500 || r.level === "ERROR").length,
        warnCount: filtered.filter((r) => r.status >= 400 && r.status < 500).length,
        slowCount: filtered.filter((r) => r.latencyMs >= 1500).length,
      };
      if (query.service) filtered = filtered.filter((r) => r.service === query.service);
      if (query.level) filtered = filtered.filter((r) => r.level === query.level);
      if (query.statusGroup === "5xx") filtered = filtered.filter((r) => r.status >= 500);
      if (query.statusGroup === "4xx") filtered = filtered.filter((r) => r.status >= 400 && r.status < 500);
      if (query.statusGroup === "slow") filtered = filtered.filter((r) => r.latencyMs >= 1500);
      if (query.keyword) {
        const kw = query.keyword.toLowerCase();
        filtered = filtered.filter((r) =>
          `${r.path} ${r.routePattern} ${r.message} ${r.traceId} ${r.requestId}`.toLowerCase().includes(kw),
        );
      }
      const start = (query.page - 1) * query.size;
      return {
        records: filtered.slice(start, start + query.size),
        total: filtered.length,
        page: query.page,
        size: query.size,
        summary,
      };
    },
    async clear(olderThanIso) {
      const before = rows.length;
      if (!olderThanIso) {
        rows.length = 0;
        return before;
      }
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (rows[i].occurredAt < olderThanIso) rows.splice(i, 1);
      }
      return before - rows.length;
    },
  };
}

test("SystemLogService ingests, classifies, filters and clears logs safely", async () => {
  const repo = createInMemoryRepository();
  const service = new SystemLogService(repo);
  const now = new Date().toISOString();

  const ingested = await service.ingestRaw([
    {
      occurredAt: now,
      service: "core",
      method: "post",
      path: "/api/auth/sms/send",
      routePattern: "/api/auth/sms/send",
      status: 500,
      latencyMs: 320.46,
      traceId: "tr-500",
      requestId: "req-500",
      userId: 7,
      clientIp: "1.2.3.4",
      userAgent: "TestAgent",
      message: "Upstream SMS timeout",
    },
    {
      occurredAt: now,
      service: "agent",
      method: "GET",
      path: "/api/agent/files",
      routePattern: "/api/agent/files",
      status: 200,
      latencyMs: 2100.2,
      traceId: "tr-slow",
      message: "slow_request",
    },
    {
      // malformed entry should be skipped
      occurredAt: "",
      service: "",
      method: "GET",
      path: "",
      status: "invalid",
    },
  ]);

  assert.equal(ingested, 2);
  assert.equal(repo.rows.length, 2);

  const all = await service.list({ page: 1, size: 20, hours: 24 });
  assert.equal(all.total, 2);
  assert.equal(all.summary.errorCount, 1);
  assert.equal(all.summary.slowCount, 1);

  const only5xx = await service.list({ page: 1, size: 20, hours: 24, statusGroup: "5xx" });
  assert.equal(only5xx.total, 1);
  assert.equal(only5xx.records[0].level, "ERROR");
  assert.equal(only5xx.records[0].traceId, "tr-500");

  const cleared = await service.clear();
  assert.equal(cleared.deleted, 2);
  assert.equal(repo.rows.length, 0);
});

test("handleSystemLogAdminRequest rejects non-admin and serves admin queries", async () => {
  const repo = createInMemoryRepository();
  const service = new SystemLogService(repo);
  const jwtSecret = "system-logs-test-secret-with-at-least-32-bytes";
  const fakeEnv = { JWT_SECRET: jwtSecret };

  const makeAuth = (role) => ({
    async authenticateAccessToken() {
      return { user: { id: 1, role, status: 1, authVersion: 0 }, claims: { sub: "1", role } };
    },
  });

  const userToken = await signJwtToken("1", jwtSecret, { role: "USER", ver: 0, type: "access" }, 600);
  const userReq = new Request("https://core.internal/api/admin/system-logs?hours=24", {
    headers: { authorization: `Bearer ${userToken}` },
  });
  const forbidden = await handleSystemLogAdminRequest(userReq, fakeEnv, makeAuth("USER"), service);
  assert.equal(forbidden?.status, 403);

  const adminToken = await signJwtToken("1", jwtSecret, { role: "ADMIN", ver: 0, type: "access" }, 600);
  const adminReq = new Request("https://core.internal/api/admin/system-logs?hours=24", {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  const ok = await handleSystemLogAdminRequest(adminReq, fakeEnv, makeAuth("ADMIN"), service);
  assert.equal(ok?.status, 200);
  const body = await ok.json();
  assert.equal(body.code, 200);
  assert.equal(body.data.total, 0);
});

test('remote logs require a current administrator; archive is read only and an outage never switches stores',async t=>{
  const repo=createInMemoryRepository(), service=new SystemLogService(repo);
  const env={ADMIN_LOG_URL:'https://dinqor-admin-logs.fixture.workers.dev',LOG_OPERATOR_TOKEN:'o'.repeat(40)};
  const call=(role,path='',method='GET')=>handleSystemLogAdminRequest(new Request('https://core.internal/api/admin/system-logs'+path,{
    method,headers:{authorization:'Bearer private','x-user-id':'999','x-user-role':'ADMIN'},
  }),env,{authenticateAccessToken:async()=>({kind:'authenticated',user:{id:37,role}})},service);
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({code:200,data:{source:'admin',sampled:true,records:[]}}));
  assert.equal((await call('USER')).status,403);
  assert.equal((await call('ADMIN','?source=legacy','DELETE')).status,403);
  assert.equal((await call('ADMIN','?olderThanHours=invalid','DELETE')).status,400);
  assert.equal((await (await call('ADMIN','?source=legacy')).json()).data.source,'legacy');
  assert.equal(fetch.mock.callCount(),0);
  assert.equal((await (await call('ADMIN')).json()).data.source,'admin');
  const [url,init]=fetch.mock.calls[0].arguments;
  assert.equal(url,env.ADMIN_LOG_URL+'/internal/v1/logs/list');
  assert.equal(init.headers['x-user-id'],'37');assert.equal(init.headers.authorization,undefined);
  assert.equal(init.redirect,'manual');
  assert.equal(init.headers['x-dinqor-service-token'],env.LOG_OPERATOR_TOKEN);
  fetch.mock.mockImplementation(async()=>Response.json({code:429},{status:429}));
  assert.equal((await call('ADMIN')).status,429);
  fetch.mock.mockImplementation(async()=>{throw Error('down');});
  assert.equal((await call('ADMIN')).status,503);
  assert.equal((await call('ADMIN','','DELETE')).status,503);
});
