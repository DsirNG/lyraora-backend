import assert from "node:assert/strict";
import test from "node:test";
import { ExternalPublicationService } from "../.test-build/services/external-publication-service.js";
import { PlatformPublicationError } from "../.test-build/mappers/platform-integration-publication-mapper.js";

function harness({ synced = true, removeImpl, clearResult = true, removeSupported = true, delivery = null } = {}) {
  const state = { removed: [], cleared: [], externalId: "7717230298149453878" };
  const repository = {
    async findOwnedPost() { return null; },
    async findSucceeded() {
      return synced ? { platform: "juejin", externalId: state.externalId, url: null, delivery } : null;
    },
    async countCsdnPublishedSince() { return 0; },
    async claimCsdnCooldown() { return true; },
    async claimAttempt() { return true; },
    async markSucceeded() { return true; },
    async markFailed() {},
    async removeSucceeded(input) { state.cleared.push(input); return clearResult; },
  };
  const platform = {
    async publish() { throw new Error("publish is not part of this flow"); },
    ...(removeSupported
      ? {
        async remove(input) {
          state.removed.push(input);
          if (removeImpl) return removeImpl(input);
        },
      }
      : {}),
  };
  return { service: new ExternalPublicationService(repository, { async read() { return ""; } }, platform), state };
}

test("unsync removes the platform article and then clears the ledger entry", async () => {
  const { service, state } = harness();
  const result = await service.unsync(1, 142, "juejin");
  assert.deepEqual(result, { platform: "juejin", externalId: "7717230298149453878" });
  assert.equal(state.removed.length, 1);
  assert.equal(state.removed[0].externalId, "7717230298149453878");
  assert.equal(state.cleared.length, 1);
  assert.equal(state.cleared[0].externalId, "7717230298149453878");
});

test("unsync hands the recorded delivery to the platform so a draft is not deleted as a published article", async () => {
  const { service, state } = harness({ delivery: "draft" });
  await service.unsync(1, 142, "juejin");
  assert.equal(state.removed[0].delivery, "draft");
});

test("unsync leaves delivery unset for ledger rows written before the column existed", async () => {
  const { service, state } = harness({ delivery: null });
  await service.unsync(1, 142, "juejin");
  assert.equal("delivery" in state.removed[0], false);
});

test("a failed platform removal keeps the ledger entry so the user can retry", async () => {  const { service, state } = harness({
    removeImpl: () => { throw new PlatformPublicationError(503, "掘金删除文章失败：掘金接口暂不可用", true, null); },
  });
  await assert.rejects(service.unsync(1, 142, "juejin"), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "PLATFORM_REMOVE_FAILED");
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(state.cleared.length, 0);
});

test("unsync reports a missing sync instead of inventing one", async () => {
  const { service } = harness({ synced: false });
  await assert.rejects(service.unsync(1, 142, "juejin"), (error) => {
    assert.equal(error.status, 404);
    assert.equal(error.code, "PUBLICATION_NOT_FOUND");
    return true;
  });
});

test("a platform without a removal path is refused explicitly", async () => {
  const { service, state } = harness({ removeSupported: false });
  await assert.rejects(service.unsync(1, 142, "juejin"), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "PLATFORM_REMOVE_UNSUPPORTED");
    return true;
  });
  assert.equal(state.cleared.length, 0);
});

test("a ledger entry that moved on is reported rather than silently dropped", async () => {
  const { service } = harness({ clearResult: false });
  await assert.rejects(service.unsync(1, 142, "juejin"), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "PUBLICATION_RECORD_CHANGED");
    return true;
  });
});
