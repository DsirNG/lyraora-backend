import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1AuthenticatorMapper } from "../.test-build/mappers/d1-authenticator-mapper.js";
import { AesAuthenticatorCipher } from "../.test-build/mappers/authenticator-cipher.js";
import { AuthenticatorService } from "../.test-build/services/authenticator-service.js";
import { handleAuthenticatorRequest } from "../.test-build/controllers/authenticator-controller.js";
import {
  buildOtpauthUri,
  computeTotpWindow,
  normalizeBase32Secret,
  parseOtpauthUri,
} from "../.test-build/services/totp-generator.js";

const MASTER_KEY = randomBytes(32).toString("base64");
// RFC 6238 standard ASCII seed "12345678901234567890" encoded in Base32:
const RFC6238_SHA1_BASE32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

function createFixture(t) {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());
  const mapper = new D1AuthenticatorMapper(db.binding);
  const cipher = new AesAuthenticatorCipher(MASTER_KEY);
  const service = new AuthenticatorService(mapper, cipher);
  return { db, mapper, cipher, service };
}

test("RFC 6238 SHA1 test vectors and otpauth URI round-trip match Google/Microsoft Authenticator", async () => {
  // 59 seconds -> counter = 1 -> 8-digit code in RFC 6238 Appendix B is 94287082 (6-digit: 287082)
  const w59 = await computeTotpWindow(RFC6238_SHA1_BASE32, "SHA1", 8, 30, 59_000);
  assert.equal(w59.code, "94287082");

  const w59Six = await computeTotpWindow(RFC6238_SHA1_BASE32, "SHA1", 6, 30, 59_000);
  assert.equal(w59Six.code, "287082");
  assert.equal(w59Six.validFromMs, 30_000);
  assert.equal(w59Six.expiresAtMs, 60_000);

  // 1111111109 seconds -> RFC 6238 SHA1 8-digit vector = 07081804
  const w111 = await computeTotpWindow(RFC6238_SHA1_BASE32, "SHA1", 8, 30, 1_111_111_109_000);
  assert.equal(w111.code, "07081804");

  const uri = buildOtpauthUri({
    issuer: "GitHub",
    accountName: "dev@example.com",
    secret: normalizeBase32Secret("jbsw y3dp ehpk 3pxp===="),
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  });
  const parsed = parseOtpauthUri(uri);
  assert.deepEqual(parsed, {
    issuer: "GitHub",
    accountName: "dev@example.com",
    secret: "JBSWY3DPEHPK3PXP",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  });
});

test("encrypted storage never persists plaintext secrets, isolates users, and rejects cross-user AAD tampering", async (t) => {
  const { db, service } = createFixture(t);
  const fixedNow = Date.UTC(2026, 11, 3, 10, 0, 10);

  const created = await service.createAccount(
    101,
    {
      issuer: "Google",
      accountName: "alice@gmail.com",
      secret: "JBSWY3DPEHPK3PXP",
    },
    fixedNow,
  );
  assert.equal(created.item.issuer, "Google");
  assert.equal(created.item.accountName, "alice@gmail.com");
  assert.equal(created.item.code.length, 6);
  assert.equal(created.item.nextCode.length, 6);
  assert.equal("secret" in created.item, false);

  const rawRow = db.sqlite
    .prepare("SELECT * FROM user_authenticator_account WHERE id = ?")
    .get(created.item.id);
  assert.ok(!JSON.stringify(rawRow).includes("JBSWY3DPEHPK3PXP"));
  assert.ok(rawRow.encrypted_secret.startsWith("v1."));

  // User 202 cannot list, export, update, or delete User 101's token
  const otherList = await service.listAccounts(202, fixedNow);
  assert.equal(otherList.items.length, 0);
  await assert.rejects(service.exportAccount(202, created.item.id), (err) => err.status === 404);
  await assert.rejects(service.deleteAccount(202, created.item.id), (err) => err.status === 404);

  //Owner export returns standard otpauth URI
  const exported = await service.exportAccount(101, created.item.id);
  assert.equal(exported.secret, "JBSWY3DPEHPK3PXP");
  assert.ok(exported.otpauthUri.startsWith("otpauth://totp/"));

  // Direct DB user_id tampering fails AES-GCM AAD authentication
  db.sqlite
    .prepare("UPDATE user_authenticator_account SET user_id = 202 WHERE id = ?")
    .run(created.item.id);
  await assert.rejects(service.listAccounts(202, fixedNow), (err) => err.status === 500);
});

test("batch import deduplicates repeated secrets idempotently and controller sets cache-control no-store", async (t) => {
  const { service } = createFixture(t);
  let activeUser = { id: 77, username: "u77", role: "USER" };
  const dispatch = (path, method, body) =>
    handleAuthenticatorRequest(
      new Request(`https://core.test${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }),
      service,
      async () => activeUser,
    );

  const importRes = await dispatch("/api/authenticator/accounts/import", "POST", {
    items: [
      { issuer: "GitHub", accountName: "user1", secret: "JBSWY3DPEHPK3PXP" },
      { issuer: "GitHub Duplicate", accountName: "user1", secret: "jbsw y3dp ehpk 3pxp" },
      {
        otpauthUri:
          "otpauth://totp/AWS:ops@company.io?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=AWS",
      },
    ],
  });
  assert.equal(importRes.status, 200);
  assert.equal(importRes.headers.get("cache-control"), "no-store");
  const importPayload = await importRes.json();
  assert.equal(importPayload.data.importedCount, 2);
  assert.equal(importPayload.data.skippedDuplicates, 1);

  // Re-importing the exact same batch skips both existing secrets without error
  const secondRes = await dispatch("/api/authenticator/accounts/import", "POST", {
    items: [
      { issuer: "GitHub", accountName: "user1", secret: "JBSWY3DPEHPK3PXP" },
      {
        otpauthUri:
          "otpauth://totp/AWS:ops@company.io?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=AWS",
      },
    ],
  });
  const secondPayload = await secondRes.json();
  assert.equal(secondPayload.data.importedCount, 0);
  assert.equal(secondPayload.data.skippedDuplicates, 2);

  // Pin & rename update
  const firstId = importPayload.data.items[0].id;
  const updateRes = await dispatch(`/api/authenticator/accounts/${firstId}`, "PUT", {
    issuer: "GitHub Enterprise",
    accountName: "lead@company.io",
    isPinned: true,
  });
  assert.equal(updateRes.status, 200);
  const updated = (await updateRes.json()).data.item;
  assert.equal(updated.issuer, "GitHub Enterprise");
  assert.equal(updated.isPinned, true);

  // List returns pinned item first
  const listRes = await dispatch("/api/authenticator/accounts", "GET");
  const listed = (await listRes.json()).data.items;
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, firstId);

  // Unauthenticated request returns 401 with no-store
  activeUser = Response.json({ code: 401, message: "未登录或登录已过期", data: null }, { status: 401 });
  const unauthRes = await dispatch("/api/authenticator/accounts", "GET");
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get("cache-control"), "no-store");
});
