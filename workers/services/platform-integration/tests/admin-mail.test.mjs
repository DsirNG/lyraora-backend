import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1MailSettingsMapper } from "../.test-build/mappers/d1-mail-settings-mapper.js";
import { MailSettingsService } from "../.test-build/services/mail-settings-service.js";
import { handleAdminMailRequest } from "../.test-build/controllers/admin-mail-controller.js";
import { ResendVerificationMailMapper } from "../.test-build/mappers/resend-verification-mail-mapper.js";
import { ResendTransactionalMailMapper } from "../.test-build/mappers/resend-transactional-mail-mapper.js";
const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(8)));
test("managed mail persists encrypted keys, retains on blank edits, and disables without environment fallback", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const repository = new D1MailSettingsMapper(db.binding),
      service = new MailSettingsService(repository, {
        RESEND_API_KEY: "environment-secret",
        MAIL_FROM: "test@example.com",
        MAIL_CREDENTIAL_ENCRYPTION_KEY: key,
      });
    assert.equal((await service.view()).source, "admin");
    await service.save(
      {
        enabled: true,
        sender: "DinQorAI <mail@example.com>",
        apiKey: "managed-secret",
      },
      1,
    );
    const stored = await repository.find();
    assert.equal(stored.encryptedApiKey.includes("managed-secret"), false);
    const mailView = await service.view();
    assert.equal(
      JSON.stringify(mailView).includes("managed-secret"),
      false,
    );
    assert.equal(mailView.apiKeyHint, "mana••••cret");
    await service.save(
      { enabled: true, sender: "mail@example.com", apiKey: "" },
      1,
    );
    assert.equal(
      (await repository.find()).encryptedApiKey,
      stored.encryptedApiKey,
    );
    assert.equal((await service.runtime()).RESEND_API_KEY, "managed-secret");
    const broken = new MailSettingsService(repository, {
      RESEND_API_KEY: "env",
      MAIL_CREDENTIAL_ENCRYPTION_KEY: btoa(
        String.fromCharCode(...new Uint8Array(32).fill(9)),
      ),
    });
    await assert.rejects(() => broken.runtime());
    await service.save(
      { enabled: false, sender: "mail@example.com", clearApiKey: true },
      1,
    );
    assert.equal((await service.runtime()).RESEND_API_KEY, undefined);
    await assert.rejects(() =>
      service.save({ enabled: true, sender: "mail@example.com" }, 1),
    );
    const noKey = new MailSettingsService(repository, {});
    await assert.rejects(() =>
      noKey.save(
        { enabled: true, sender: "mail@example.com", apiKey: "new" },
        1,
      ),
    );
    for (const sender of [
      "mail@example.com\r\nBcc: bad@example.com",
      "invalid",
      "a@b",
      "Display <a@example.com",
    ]) {
      await assert.rejects(() => service.save({ enabled: false, sender }, 1));
    }
    const denied = await handleAdminMailRequest(
      new Request("https://test/api/admin/mail"),
      service,
    );
    assert.equal(denied.status, 401);
    assert.equal(
      (
        await handleAdminMailRequest(
          new Request("https://test/api/admin/mail", {
            headers: { "x-user-id": "2", "x-user-role": "USER" },
          }),
          service,
        )
      ).status,
      403,
    );
  } finally {
    db.close();
  }
});
test("verification/reminder sends use managed credentials and persist metadata only, including unknown transport outcomes", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url)),
    oldFetch = globalThis.fetch;
  try {
    const service = new MailSettingsService(
      new D1MailSettingsMapper(db.binding),
      { MAIL_CREDENTIAL_ENCRYPTION_KEY: key },
    );
    await service.save(
      {
        enabled: true,
        sender: "mail@example.com",
        apiKey: "test-managed-secret",
      },
      1,
    );
    const env = await service.runtime();
    const sent = [];
    globalThis.fetch = async (url, init) => {
      sent.push({ url, init });
      return new Response("private response", { status: 200 });
    };
    assert.equal(
      await new ResendVerificationMailMapper(env, service).send(
        "private@example.com",
        "123456",
      ),
      true,
    );
    assert.equal(
      await new ResendTransactionalMailMapper(env, service).send({
        email: "private@example.com",
        subject: "private subject",
        text: "private body",
        html: null,
      }),
      true,
    );
    assert.equal(
      sent[0].init.headers.authorization,
      "Bearer test-managed-secret",
    );
    globalThis.fetch = async () =>
      new Response("secret provider error", { status: 403 });
    assert.equal(
      await new ResendVerificationMailMapper(env, service).send(
        "private@example.com",
        "123456",
      ),
      false,
    );
    globalThis.fetch = async () => {
      throw new Error("private network error");
    };
    assert.equal(
      await new ResendVerificationMailMapper(env, service).send(
        "private@example.com",
        "123456",
      ),
      false,
    );
    const logs = await service.logs("2000", "2100", 20, 0);
    assert.equal(logs.total, 4);
    assert.deepEqual(
      new Set(logs.records.map((row) => row.status)),
      new Set(["ACCEPTED", "FAILED", "UNKNOWN"]),
    );
    const serialized = JSON.stringify(logs);
    for (const secret of [
      "private@",
      "123456",
      "test-managed-secret",
      "private body",
      "private subject",
      "private response",
      "secret provider error",
      "private network error",
    ])
      assert.equal(serialized.includes(secret), false);
    const read = await handleAdminMailRequest(
      new Request("https://test/api/admin/mail/logs?days=30", {
        headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
      }),
      service,
    );
    assert.equal(read.status, 200);
  } finally {
    globalThis.fetch = oldFetch;
    db.close();
  }
});
