import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1ServiceRegistryMapper } from "../.test-build/mappers/d1-service-registry-mapper.js";
import { HttpServiceHealthMapper } from "../.test-build/mappers/http-service-health-mapper.js";
import { permittedHealthUrl } from "../.test-build/services/service-health-policy.js";
import { ServiceRegistryService } from "../.test-build/services/service-registry-service.js";
import { handleServiceRegistryRequest } from "../.test-build/controllers/service-registry-controller.js";
import { apiError } from "@dinqor/worker-runtime";

const input = { name: "converter", environment: "production", owner: "operations", description: "Document converter",
  healthUrl: "https://health.example.com/healthz", intervalSeconds: 60, failureThreshold: 3, lifecycle: "active" };
const probeResult = (success) => ({ success, httpStatus: success ? 200 : 503, latencyMs: 12, reason: success ? "ok" : "http_error" });

test("registry persists, rejects duplicates, claims due work once, thresholds failures, recovers and marks stale probes offline", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    let now = Date.parse("2026-12-02T00:00:00Z");
    let success = false;
    let calls = 0;
    const repository = new D1ServiceRegistryMapper(db.binding);
    const service = new ServiceRegistryService(repository, { check: async () => { calls++; return probeResult(success); } }, "health.example.com", () => now);
    const created = await service.save(input, 1);
    assert.equal(created.status, "unknown");
    assert.equal(created.leaseToken, undefined);
    assert.equal(await service.save(input, 1), "conflict");
    const otherEnv = await service.save({ ...input, environment: "staging", lifecycle: "paused" }, 1);
    assert.equal(otherEnv.status, "paused");
    for (let i = 0; i < 3; i++) {
      await Promise.all([service.run(), service.run()]);
      assert.equal((await service.list()).services.find(row => row.id === created.id).status, i === 2 ? "unavailable" : "degraded");
      now += 60_000;
    }
    assert.equal(calls, 3);
    success = true;
    await service.run();
    const row = (await service.list()).services.find(row => row.id === created.id);
    assert.equal(row.status, "ready");
    assert.equal(row.failures, 0);
    assert.ok(row.lastSuccessAt);
    assert.equal((await service.history(created.id)).length, 4);
    now += 181_000;
    assert.equal((await service.list()).services.find(row => row.id === created.id).status, "offline");
    assert.equal(await service.save({ ...input, revision: created.revision + 1 }, 1, created.id), "conflict");
    assert.equal(await service.remove(created.id, row.revision, 1), "removed");
    assert.equal((await service.list()).services.length, 1);
    assert.equal((await service.history(created.id)).length, 4);
    await service.run();
    assert.equal(calls, 4);
    assert.equal(await service.history("nonexistent"), null);
  } finally { db.close(); }
});

test("expired leases are reclaimed, stale probe completion cannot overwrite an edit, paused and disabled registrations are not claimed", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    let now = Date.parse("2026-12-02T00:00:00Z");
    const repository = new D1ServiceRegistryMapper(db.binding);
    const service = new ServiceRegistryService(repository, { check: async () => probeResult(true) }, "health.example.com", () => now);
    const created = await service.save(input, 1);
    const [first] = await repository.claim(new Date(now).toISOString(), new Date(now + 45000).toISOString(), "lease-1");
    assert.equal((await repository.claim(new Date(now).toISOString(), new Date(now + 45000).toISOString(), "duplicate")).length, 0);
    now += 46000;
    const [second] = await repository.claim(new Date(now).toISOString(), new Date(now + 45000).toISOString(), "lease-2");
    await repository.complete(first, { ...probeResult(false), checkedAt: new Date(now).toISOString() }, new Date(now + 60000).toISOString());
    assert.equal((await service.history(created.id)).length, 0);
    await service.save({ ...input, revision: created.revision, lifecycle: "disabled" }, 1, created.id);
    await repository.complete(second, { ...probeResult(true), checkedAt: new Date(now).toISOString() }, new Date(now + 60000).toISOString());
    assert.equal((await service.history(created.id)).length, 0);
    assert.equal((await service.list()).services[0].status, "disabled");
    assert.equal((await repository.claim(new Date(now).toISOString(), new Date(now + 45000).toISOString(), "lease-3")).length, 0);
    await service.save({ ...input, revision: 2, lifecycle: "paused" }, 1, created.id);
    assert.equal((await service.list()).services[0].status, "paused");
    assert.equal((await repository.claim(new Date(now).toISOString(), new Date(now + 45000).toISOString(), "lease-4")).length, 0);
  } finally { db.close(); }
});

test("probe history skips redundant steady-state healthy checks, bounds abnormal records, and cleans aged registrations", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    let now = Date.parse("2026-12-02T00:00:00Z");
    let healthy = true;
    const repository = new D1ServiceRegistryMapper(db.binding);
    const service = new ServiceRegistryService(repository, { check: async () => probeResult(healthy) }, "health.example.com", () => now);
    const created = await service.save(input, 1);
    for (let i = 0; i < 10; i++) { await service.run(); now += 60000; }
    assert.equal((await service.history(created.id)).length, 1, "unchanged healthy probes only record initial baseline");
    healthy = false;
    for (let i = 0; i < 105; i++) { await service.run(); now += 60000; }
    assert.equal((await service.history(created.id)).length, 100);
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM admin_service_probe_history").get().n, 100);
    await service.remove(created.id, 1, 1);
    now += 31 * 86400000;
    await service.run();
    assert.equal(await service.history(created.id), null);
  } finally { db.close(); }
});

test("only exact allowed public HTTPS hosts can be probed; redirects and bodies are not consumed", async () => {
  const allowed = "health.example.com,127.0.0.1,foo.internal,169.254.169.254";
  for (const url of ["http://health.example.com/", "https://health.example.com.evil.com/", "https://a.health.example.com/", "https://health.example.com:8443/", "https://user:pass@health.example.com/", "https://health.example.com/?token=x", "https://health.example.com/#x", "https://127.0.0.1/", "https://[::1]/", "https://foo.internal/", "https://169.254.169.254/"]) assert.equal(permittedHealthUrl(url, allowed), null, url);
  assert.equal(permittedHealthUrl(input.healthUrl, allowed), input.healthUrl);
  let called = 0, cancelled = false;
  const probe = new HttpServiceHealthMapper("health.example.com", async (url, options) => {
    called++;
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal);
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 302, headers: { location: "http://127.0.0.1" } });
  });
  assert.equal((await probe.check(input.healthUrl)).reason, "redirect_blocked");
  assert.equal(cancelled, true);
  assert.equal((await probe.check("https://evil.example/healthz")).reason, "target_not_allowed");
  assert.equal(called, 1);
  assert.equal((await new HttpServiceHealthMapper("health.example.com", async () => { throw new Error("private credential payload"); }).check(input.healthUrl)).reason, "connection_failed");
});

test("registry API enforces admin auth, validates input and revision and uses real HTTP errors", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const service = new ServiceRegistryService(new D1ServiceRegistryMapper(db.binding), { check: async () => probeResult(true) }, "health.example.com");
    const req = (method, body, path = "/api/admin/services/registry") => new Request("https://core.example" + path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const code of [401, 403]) assert.equal((await handleServiceRegistryRequest(req("GET"), service, async () => apiError(code, "denied"))).status, code);
    for (const field of [{ healthUrl: "http://127.0.0.1/" }, { intervalSeconds: 1 }, { failureThreshold: 0 }, { name: "" }, { lifecycle: "removed" }]) assert.equal((await handleServiceRegistryRequest(req("POST", { ...input, ...field }), service, async () => 1)).status, 400);
    const created = await (await handleServiceRegistryRequest(req("POST", input), service, async () => 1)).json();
    assert.equal(created.code, 200);
    assert.equal((await handleServiceRegistryRequest(req("POST", input), service, async () => 1)).status, 409);
    assert.equal((await handleServiceRegistryRequest(req("DELETE", { revision: 2 }, `/api/admin/services/registry/${created.data.id}`), service, async () => 1)).status, 409);
    assert.equal((await handleServiceRegistryRequest(req("DELETE", { revision: 1 }, `/api/admin/services/registry/${created.data.id}`), service, async () => 1)).status, 200);
    assert.equal((await handleServiceRegistryRequest(req("POST", { ...input, name: "x".repeat(9000) }), service, async () => 1)).status, 413);
  } finally { db.close(); }
});

test("autoRegister idempotently registers allowed cluster services and probes them immediately", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    let probed = 0;
    const service = new ServiceRegistryService(
      new D1ServiceRegistryMapper(db.binding),
      { check: async () => { probed += 1; return probeResult(true); } },
      "health.example.com",
    );
    const req = new Request("https://core.example/internal/admin/services/auto-register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operator: 1,
        entries: [
          { name: "dinqor-core", environment: "production", healthUrl: "https://health.example.com/healthz" },
          { name: "evil-service", environment: "production", healthUrl: "https://evil.example/healthz" },
        ],
      }),
    });
    const first = await (await handleServiceRegistryRequest(req, service, async () => 1)).json();
    assert.deepEqual(first.data.registered, ["dinqor-core"]);
    assert.deepEqual(first.data.skipped, ["evil-service"]);
    assert.equal(probed, 1);

    const list = await service.list();
    assert.equal(list.services.length, 1);
    assert.equal(list.services[0].status, "ready");

    const second = await service.autoRegister([
      { name: "dinqor-core", environment: "production", healthUrl: "https://health.example.com/healthz" },
    ], 1);
    assert.deepEqual(second.registered, []);
    assert.deepEqual(second.skipped, ["dinqor-core"]);
    assert.equal(probed, 1);
    assert.equal((await service.list()).services[0].intervalSeconds, 1800);

    const legacy = await service.save({
      name: "dinqor-legacy",
      environment: "production",
      owner: "dinqor-cluster",
      description: "legacy 60s service",
      healthUrl: "https://health.example.com/healthz",
      intervalSeconds: 60,
      failureThreshold: 3,
      lifecycle: "active",
    }, 1);
    assert.equal(legacy.intervalSeconds, 60);
    await service.autoRegister([
      { name: "dinqor-legacy", environment: "production", healthUrl: "https://health.example.com/healthz", intervalSeconds: 1800 },
    ], 1);
    const upgraded = (await service.list()).services.find((row) => row.name === "dinqor-legacy");
    assert.equal(upgraded.intervalSeconds, 1800);
  } finally { db.close(); }
});

test('moving managed probes is reversible and preserves operator changes and history',async t=>{
  const db=testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  const host='dinqor-agent.fixture-target.workers.dev',prior='dinqor-agent.dinqor.workers.dev';
  const repo=new D1ServiceRegistryMapper(db.binding);
  const service=new ServiceRegistryService(repo,{check:async()=>probeResult(true)},[prior,host,'health.example.com'].join(','));
  const entry={...input,name:'dinqor-agent',owner:'dinqor-cluster',intervalSeconds:900,failureThreshold:5,healthUrl:`https://${prior}/healthz`};
  const first=await service.save(entry,1);
  await service.run();
  const next={...entry,previousHealthUrl:entry.healthUrl,healthUrl:`https://${host}/healthz`,description:'bootstrap',intervalSeconds:1800};
  assert.deepEqual((await service.autoRegister([next],2)).moved,['dinqor-agent']);
  const actual=await repo.find(first.id);
  assert.equal(actual.revision,2);
  assert.equal(actual.healthUrl,next.healthUrl);
  for(const field of ['intervalSeconds','description','failureThreshold','lifecycle'])assert.equal(actual[field],entry[field]);
  assert.equal((await service.history(first.id)).length,2);
  assert.deepEqual((await service.autoRegister([next],2)).skipped,['dinqor-agent']);
  assert.equal((await repo.find(first.id)).revision,2);
  assert.deepEqual((await service.autoRegister([{...entry,previousHealthUrl:next.healthUrl}],2)).moved,['dinqor-agent']);
  assert.equal((await repo.find(first.id)).healthUrl,entry.healthUrl);
  for(const bad of [{healthUrl:`https://${host}/another`},{healthUrl:'https://dinqor-agent.unapproved.workers.dev/healthz'},
    {owner:'custom'},{environment:'qa'},{previousHealthUrl:input.healthUrl}]) {
    assert.deepEqual((await service.autoRegister([{...next,...bad}],2)).review,['dinqor-agent']);
  }
  const custom=await service.save({...entry,healthUrl:input.healthUrl,revision:3,lifecycle:'paused',intervalSeconds:60},1,first.id);
  assert.deepEqual((await service.autoRegister([next],2)).review,['dinqor-agent']);
  assert.equal((await repo.find(first.id)).revision,custom.revision);
  assert.equal((await repo.find(first.id)).healthUrl,input.healthUrl);
  assert.equal((await repo.find(first.id)).lifecycle,'paused');
});
