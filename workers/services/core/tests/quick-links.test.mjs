import assert from "node:assert/strict";
import test from "node:test";
import { apiError } from "@dinqor/worker-runtime";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { handleQuickLinksRequest } from "../.test-build/controllers/quick-links-controller.js";
import { D1QuickLinksMapper } from "../.test-build/mappers/d1-quick-links-mapper.js";
import { QuickLinksService } from "../.test-build/services/quick-links-service.js";

function createFixture(t) {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());
  const service = new QuickLinksService(new D1QuickLinksMapper(db.binding), () => 1_800_000_000_000);
  const req = (method, path, body) =>
    new Request(`https://core.example${path}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  return { db, service, req };
}

test("migration seeds public Keenable and Tavily quick links and omits admin audit fields publicly", async (t) => {
  const { service, req } = createFixture(t);
  const response = await handleQuickLinksRequest(
    req("GET", "/api/quick-links"),
    service,
    async () => apiError(401, "unauthorized"),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const json = await response.json();
  assert.equal(json.code, 200);
  assert.deepEqual(
    json.data.records.map((item) => item.url),
    ["https://keenable.ai/", "https://www.tavily.com/"],
  );
  assert.equal("createdBy" in json.data.records[0], false);
  assert.equal("updatedBy" in json.data.records[0], false);
});

test("admin quick links enforce auth, validate URLs, handle duplicates, sort order, toggle and delete", async (t) => {
  const { service, req } = createFixture(t);
  const call = (method, path, body, auth = async () => 7) =>
    handleQuickLinksRequest(req(method, path, body), service, auth);

  for (const status of [401, 403]) {
    const denied = await call("GET", "/api/admin/quick-links", undefined, async () => apiError(status, "denied"));
    assert.equal(denied.status, status);
  }

  assert.equal((await call("POST", "/api/quick-links", {})).status, 405);
  assert.equal((await call("GET", "/api/admin/quick-links/seed-keenable")).status, 405);

  for (const invalid of [
    { title: "", url: "https://example.com/" },
    { title: "Bad scheme", url: "javascript:alert(1)" },
    { title: "Data URL", url: "data:text/html,<script>alert(1)</script>" },
    { title: "Userinfo", url: "https://user:pass@example.com/" },
    { title: "HTTP icon", url: "https://example.com/", iconUrl: "http://example.com/icon.png" },
    { title: "Bad order", url: "https://example.com/", sortOrder: 1.5 },
    { title: "Bad enabled", url: "https://example.com/", enabled: "yes" },
  ]) {
    assert.equal((await call("POST", "/api/admin/quick-links", invalid)).status, 400, JSON.stringify(invalid));
  }

  assert.equal(
    (await call("POST", "/api/admin/quick-links", { title: "x".repeat(9000), url: "https://example.com/" })).status,
    413,
  );

  const dup = await call("POST", "/api/admin/quick-links", { title: "Keenable Dup", url: "https://keenable.ai/" });
  assert.equal(dup.status, 409);

  const createdRes = await call("POST", "/api/admin/quick-links", {
    title: "Cloudflare",
    url: "https://www.cloudflare.com/",
    description: "Web 性能与安全",
    category: "云服务",
    sortOrder: 5,
    enabled: true,
  });
  assert.equal(createdRes.status, 200);
  const created = (await createdRes.json()).data;
  assert.equal(created.createdBy, 7);
  assert.equal(created.updatedBy, 7);

  const publicAfterCreate = await (await call("GET", "/api/quick-links")).json();
  assert.equal(publicAfterCreate.data.records[0].title, "Cloudflare");

  const updatedRes = await call("PUT", `/api/admin/quick-links/${created.id}`, { enabled: false, title: "Cloudflare Hidden" });
  assert.equal(updatedRes.status, 200);
  assert.equal((await updatedRes.json()).data.enabled, false);

  const publicAfterHide = await (await call("GET", "/api/quick-links")).json();
  assert.equal(publicAfterHide.data.records.some((item) => item.id === created.id), false);

  const adminList = await (await call("GET", "/api/admin/quick-links")).json();
  assert.equal(adminList.data.records.length, 3);

  assert.equal((await call("PUT", "/api/admin/quick-links/missing-id", { title: "Nope" })).status, 404);
  assert.equal((await call("DELETE", "/api/admin/quick-links/missing-id")).status, 404);

  const deletedRes = await call("DELETE", `/api/admin/quick-links/${created.id}`);
  assert.equal(deletedRes.status, 200);

  const deletedSeedRes = await call("DELETE", "/api/admin/quick-links/seed-tavily");
  assert.equal(deletedSeedRes.status, 200);

  const finalPublic = await (await call("GET", "/api/quick-links")).json();
  assert.deepEqual(finalPublic.data.records.map((item) => item.id), ["seed-keenable"]);
});
