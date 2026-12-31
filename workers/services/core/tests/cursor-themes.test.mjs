import assert from "node:assert/strict";
import test from "node:test";
import { apiError } from "@dinqor/worker-runtime";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { handleCursorThemeRequest } from "../.test-build/controllers/cursor-theme-controller.js";
import { D1CursorThemeMapper } from "../.test-build/mappers/d1-cursor-theme-mapper.js";
import { CursorThemeService } from "../.test-build/services/cursor-theme-service.js";

const theme = { id: "strawberry-cat", title: "Strawberry Milk Cat", description: "Test collection", author: "", version: "1.0.0-test", packageUrl: "https://assets.example/cat.zip", packageSha256: "a".repeat(64), previewUrl: "", animated: true, enabled: true, sortOrder: 10 };
function fixture(t) {
  const db = testD1(new URL("../migrations/", import.meta.url)); t.after(() => db.close());
  const service = new CursorThemeService(new D1CursorThemeMapper(db.binding));
  return (method, path, body, actor = async () => 7) => handleCursorThemeRequest(new Request(`https://example.test${path}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), service, actor);
}
test("cursor catalog enforces admin authorization, validates metadata and supports hidden themes and revision conflicts", async (t) => {
  const call = fixture(t);
  for (const code of [401, 403]) assert.equal((await call("POST", "/api/admin/cursor-themes", theme, async () => apiError(code, "denied"))).status, code);
  for (const invalid of [
    { id: "../escape" }, { title: "" }, { packageUrl: "file:///tmp/cat.zip" },
    { packageUrl: "https://user:password@assets.example/cat.zip" }, { packageSha256: "invalid" },
    { enabled: "yes" }, { animated: 1 }, { sortOrder: 0.5 }, { version: "../../../" },
  ]) assert.equal((await call("POST", "/api/admin/cursor-themes", { ...theme, ...invalid })).status, 400);
  const created = await call("POST", "/api/admin/cursor-themes", theme);
  assert.equal(created.status, 200);
  assert.equal((await created.json()).data.revision, 1);
  assert.equal((await call("POST", "/api/admin/cursor-themes", theme)).status, 409);
  let response = await call("GET", "/api/cursor-themes");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).data.records.length, 1);
  assert.equal((await call("GET", "/api/cursor-themes/strawberry-cat")).status, 200);
  assert.equal((await call("PUT", "/api/admin/cursor-themes/strawberry-cat", { revision: 0, enabled: false })).status, 409);
  const hidden = await call("PUT", "/api/admin/cursor-themes/strawberry-cat", { revision: 1, enabled: false });
  assert.equal(hidden.status, 200); assert.equal((await hidden.json()).data.revision, 2);
  assert.equal((await (await call("GET", "/api/cursor-themes")).json()).data.records.length, 0);
  assert.equal((await call("GET", "/api/cursor-themes/strawberry-cat")).status, 404);
  assert.equal((await (await call("GET", "/api/admin/cursor-themes")).json()).data.records.length, 1);
  assert.equal((await call("PUT", "/api/admin/cursor-themes/missing", { ...theme, revision: 1 })).status, 404);
});

test("concurrent cursor theme edits preserve the winning revision", async (t) => {
  const call = fixture(t); await call("POST", "/api/admin/cursor-themes", theme);
  const results = await Promise.all([call("PUT", "/api/admin/cursor-themes/strawberry-cat", { revision: 1, title: "First" }), call("PUT", "/api/admin/cursor-themes/strawberry-cat", { revision: 1, title: "Second" })]);
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
});

test("cursor theme validates, preserves and clears admin default hotspots", async (t) => {
  const call = fixture(t);
  for (const bad of [{ UnknownRole: { x: 0.5, y: 0.5 } }, { Arrow: { x: 1.5, y: 0 } }, { Arrow: { x: -0.1, y: 0 } }, { Arrow: "bad" }]) {
    assert.equal((await call("POST", "/api/admin/cursor-themes", { ...theme, id: "bad-hotspots", hotspots: bad })).status, 400);
  }
  const created = await call("POST", "/api/admin/cursor-themes", { ...theme, hotspots: { Arrow: { x: 0.1234567, y: 0.5 }, Hand: { x: 0.25, y: 0.1 } } });
  assert.equal(created.status, 200);
  assert.deepEqual((await created.json()).data.hotspots, { Arrow: { x: 0.123457, y: 0.5 }, Hand: { x: 0.25, y: 0.1 } });
  const partial = await call("PUT", "/api/admin/cursor-themes/strawberry-cat", { revision: 1, title: "Updated" });
  assert.equal(partial.status, 200);
  assert.deepEqual((await partial.json()).data.hotspots, { Arrow: { x: 0.123457, y: 0.5 }, Hand: { x: 0.25, y: 0.1 } });
  const cleared = await call("PUT", "/api/admin/cursor-themes/strawberry-cat", { revision: 2, hotspots: null });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).data.hotspots, undefined);
});

test("cursor themes enforce publisher author, minRequiredVersion, tier claim permanence, monthly counts, free claim window, points purchase and download gating", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url)); t.after(() => db.close());
  await db.binding.prepare("INSERT INTO sys_user (id, username, nickname, password, role, status, tier) VALUES (?, ?, ?, ?, ?, 1, ?)").bind(1, "admin", "Official Admin", "x", "ADMIN", "ULTRA").run();
  await db.binding.prepare("INSERT INTO sys_user (id, username, nickname, password, role, status, tier) VALUES (?, ?, ?, ?, ?, 1, ?)").bind(2, "plus_user", "Plus User", "x", "USER", "PLUS").run();
  await db.binding.prepare("INSERT INTO sys_user (id, username, nickname, password, role, status, tier) VALUES (?, ?, ?, ?, ?, 1, ?)").bind(3, "free_user", "Free User", "x", "USER", "FREE").run();
  await db.binding.prepare("INSERT INTO sys_user_points (user_id, balance) VALUES (?, ?)").bind(3, 120000).run();
  let now = Date.UTC(2026, 11, 30, 10, 0, 0);
  const service = new CursorThemeService(new D1CursorThemeMapper(db.binding), () => now);
  const call = (method, path, body, viewer = null, isAdmin = false) => handleCursorThemeRequest(
    new Request(`https://example.test${path}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }),
    service,
    {
      authorizeAdmin: async () => isAdmin ? 1 : apiError(403, "denied"),
      resolveOptionalViewer: async () => viewer,
      streamPackage: async (url) => new Response("ZIP:" + url, { status: 200, headers: { "content-type": "application/zip" } }),
    },
  );

  // Author is always bound to publishing admin, ignoring spoofed input; minRequiredVersion cannot exceed version.
  assert.equal((await call("POST", "/api/admin/cursor-themes", { ...theme, id: "bad-ver", version: "1.0.0", minRequiredVersion: "2.0.0" }, null, true)).status, 400);
  const created = await call("POST", "/api/admin/cursor-themes", {
    ...theme, id: "plus-cat", author: "Fake Author", version: "1.2.0", minRequiredVersion: "1.1.0",
    requiredTier: "PLUS", pricePoints: 50, freeClaimEnabled: false,
  }, null, true);
  assert.equal(created.status, 200);
  assert.equal((await created.json()).data.author, "Official Admin");

  // Guest cannot download or see packageUrl for restricted theme.
  const guestList = await (await call("GET", "/api/cursor-themes")).json();
  assert.equal(guestList.data.records[0].packageUrl, "");
  assert.equal(guestList.data.records[0].canDownload, false);
  assert.equal(guestList.data.monthlyTierClaimCounts, null);
  assert.equal((await call("GET", "/api/cursor-themes/plus-cat/download")).status, 401);
  assert.equal((await call("POST", "/api/cursor-themes/plus-cat/claim")).status, 401);

  // Free user cannot tier-claim PLUS theme, can buy permanently with points (50 pts = 50,000 milli-points).
  const freeViewer = { userId: 3, effectiveTier: "FREE" };
  assert.equal((await call("POST", "/api/cursor-themes/plus-cat/claim", null, freeViewer)).status, 403);
  assert.equal((await call("GET", "/api/cursor-themes/plus-cat/download", null, freeViewer)).status, 403);
  const buy = await call("POST", "/api/cursor-themes/plus-cat/purchase", null, freeViewer);
  assert.equal(buy.status, 200);
  const buyData = (await buy.json()).data;
  assert.equal(buyData.theme.owned, true);
  assert.equal(buyData.theme.ownedSource, "purchase");
  assert.equal(buyData.balanceMilli, 70000);
  // Duplicate purchase is idempotent and does not double-charge.
  const buyAgain = await (await call("POST", "/api/cursor-themes/plus-cat/purchase", null, freeViewer)).json();
  assert.equal(buyAgain.data.balanceMilli, 70000);
  assert.equal((await call("GET", "/api/cursor-themes/plus-cat/download", null, freeViewer)).status, 200);

  // PLUS user claims permanently; stays owned even after downgrading to FREE; counts toward monthly PLUS tally.
  const plusViewer = { userId: 2, effectiveTier: "PLUS" };
  const claim = await call("POST", "/api/cursor-themes/plus-cat/claim", null, plusViewer);
  assert.equal(claim.status, 200);
  const claimData = (await claim.json()).data;
  assert.equal(claimData.theme.ownedSource, "tier_claim");
  assert.equal(claimData.monthlyTierClaimCounts.total, 1);
  assert.equal(claimData.monthlyTierClaimCounts.byTier.PLUS, 1);
  const downgraded = { userId: 2, effectiveTier: "FREE" };
  assert.equal((await call("GET", "/api/cursor-themes/plus-cat/download", null, downgraded)).status, 200);

  // Limited-time free permanent claim window works for logged-in FREE user and persists after window closes.
  const start = now - 1000;
  const end = now + 60_000;
  await call("POST", "/api/admin/cursor-themes", {
    ...theme, id: "promo-dog", requiredTier: "PRO", pricePoints: 200,
    freeClaimEnabled: true, freeClaimStartAt: start, freeClaimEndAt: end,
  }, null, true);
  assert.equal((await call("POST", "/api/cursor-themes/promo-dog/claim", null, null)).status, 401);
  const promoClaim = await (await call("POST", "/api/cursor-themes/promo-dog/claim", null, freeViewer)).json();
  assert.equal(promoClaim.data.theme.ownedSource, "free_claim");
  now = end + 5_000;
  assert.equal((await call("GET", "/api/cursor-themes/promo-dog/download", null, freeViewer)).status, 200);
  assert.equal((await call("POST", "/api/cursor-themes/promo-dog/claim", null, plusViewer)).status, 403);

  // Already-owned user buying again returns 200 idempotently without charging; unowned user with insufficient points fails with 400.
  assert.equal((await call("POST", "/api/cursor-themes/promo-dog/purchase", null, freeViewer)).status, 200);
  assert.equal((await call("POST", "/api/cursor-themes/promo-dog/purchase", null, plusViewer)).status, 400);
  assert.equal((await call("GET", "/api/cursor-themes/promo-dog/download", null, plusViewer)).status, 403);

  // Admin can always download even unpublished/restricted packages.
  assert.equal((await call("GET", "/api/admin/cursor-themes/promo-dog/download", null, null, true)).status, 200);
});
