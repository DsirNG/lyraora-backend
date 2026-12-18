import test from "node:test";
import assert from "node:assert/strict";
import { TaskEmailService } from "../.test-build/services/task-email.js";
import { VerificationCodeService } from "../.test-build/services/verification-code-service.js";
test("task email verifies the exact user and address, isolates login codes and tests only saved destinations", async () => {
  const rows = new Map(), codes = new Map(), deliveries = [];
  const service = new TaskEmailService({
    async read(id) { return rows.get(id) ?? { completed: false, failed: false, customEmail: null }; },
    async save(id, prefs) { rows.set(id, prefs); },
  }, new VerificationCodeService({
    async save(key, value) { codes.set(key, value); },
    async consume(key, value) { return codes.get(key) === value && codes.delete(key); },
  }, { async deliver(email, code) { deliveries.push({ email, code }); return "sent"; } }),
  { async test(email) { deliveries.push({ email }); return true; } });
  const user = { id: 1, email: "account@example.test" };
  const customEmail = "other@example.test";
  assert.deepEqual(await service.recipient(user, "completed"), { enabled: false, email: null });
  await service.update(user, { action: "code", customEmail });
  assert.equal(codes.has(customEmail), false);
  const save = { action: "save", customEmail, completed: false, failed: true, code: deliveries[0].code };
  await assert.rejects(service.update({ ...user, id: 2 }, save), { status: 422 });
  await assert.rejects(service.update(user, { ...save, customEmail: "wrong@example.test" }), { status: 422 });
  await service.update(user, save);
  assert.equal(codes.size, 0);
  assert.deepEqual(await service.recipient(user, "failed"), { enabled: true, email: customEmail });
  await service.update(user, { action: "test", customEmail: "wrong@example.test" });
  assert.equal(deliveries[1].email, customEmail);
  await service.update(user, { ...save, customEmail: null });
  assert.equal((await service.recipient(user, "failed")).email, user.email);
});
