import assert from "node:assert/strict";
import test from "node:test";
import { ExternalPublicationService } from "../.test-build/services/external-publication-service.js";
import { PlatformPublicationError } from "../.test-build/mappers/platform-integration-publication-mapper.js";

function harness({
  postStatus = 1, publishImpl, publishedToday = 0, alreadySynced = true, now,
  recordPlatform = "wechat_mp", recordDelivery,
} = {}) {
  const state = {
    record: {
      status: alreadySynced ? "SUCCEEDED" : "NONE",
      externalId: "old-draft-id", url: "https://mp.weixin.qq.com/", token: null,
    },
    publishCalls: [],
    windows: [],
  };
  const repository = {
    async findOwnedPost(userId, postId) {
      return { id: postId, status: postStatus, userId, title: "标题", summary: "", contentInline: "正文", contentObjectKey: null,
        category: "career", categoryName: "职场成长", coverImage: "https://cdn.test/cover.png", tags: [] };
    },
    async findSucceeded() {
      return state.record.status === "SUCCEEDED"
        ? {
          platform: recordPlatform, externalId: state.record.externalId, url: state.record.url,
          ...(recordDelivery ? { delivery: recordDelivery } : {}),
        } : null;
    },
    async countCsdnPublishedSince(userId, startOfDay, startOfNextDay) {
      state.windows.push([startOfDay, startOfNextDay]);
      return publishedToday;
    },
    async claimCsdnCooldown() { return true; },
    async claimAttempt(input) {
      if (state.record.status === "SUCCEEDED" && !input.allowSucceeded) return false;
      state.record = { ...state.record, status: "PENDING", token: input.attemptToken };
      return true;
    },
    async markSucceeded(input) {
      if (state.record.status !== "PENDING" || state.record.token !== input.attemptToken) return false;
      state.record = { status: "SUCCEEDED", externalId: input.result.externalId, url: input.result.url, token: null };
      return true;
    },
    async markFailed(input) {
      if (state.record.token !== input.attemptToken) return;
      state.record = { ...state.record, status: "FAILED", token: null };
    },
  };
  const platform = {
    async publish(input) {
      state.publishCalls.push(input);
      if (publishImpl) return publishImpl(input);
      return { platform: "wechat_mp", externalId: input.existingExternalId ?? "new-draft-id", url: "https://mp.weixin.qq.com/" };
    },
  };
  return { service: new ExternalPublicationService(repository, { async read() { return ""; } }, platform, now), state };
}

test("non-forced sync of an already synced WeChat post is idempotent and never calls Platform", async () => {
  const { service, state } = harness();
  const result = await service.sync(1, 132, "wechat_mp");
  assert.equal(result.externalId, "old-draft-id");
  assert.equal(state.publishCalls.length, 0);
});

test("forced WeChat sync re-claims the succeeded record and passes the old draft ID for in-place update", async () => {
  const { service, state } = harness();
  const result = await service.sync(1, 132, "wechat_mp", {}, { force: true });
  assert.equal(state.publishCalls.length, 1);
  assert.equal(state.publishCalls[0].existingExternalId, "old-draft-id");
  assert.equal(state.publishCalls[0].post.coverImage, "https://cdn.test/cover.png");
  assert.equal(result.externalId, "old-draft-id");
  assert.equal(state.record.status, "SUCCEEDED");
});

test("a failed forced update restores the earlier successful record instead of marking it FAILED", async () => {
  const { service, state } = harness({
    publishImpl: () => { throw new PlatformPublicationError(502, "微信公众号接口调用失败，请检查配置或稍后重试"); },
  });
  await assert.rejects(service.sync(1, 132, "wechat_mp", {}, { force: true }), (error) => error.status === 502);
  assert.equal(state.record.status, "SUCCEEDED");
  assert.equal(state.record.externalId, "old-draft-id");
});

test("force is rejected for CSDN because re-publishing would duplicate a public article", async () => {
  const { service, state } = harness();
  await assert.rejects(service.sync(1, 132, "csdn", {}, { force: true }), (error) => error.status === 400);
  assert.equal(state.publishCalls.length, 0);
});

test("forced Juejin draft sync overwrites the recorded draft instead of publishing again", async () => {
  const { service, state } = harness({
    recordPlatform: "juejin",
    recordDelivery: "draft",
    publishImpl: (input) => ({
      platform: "juejin", externalId: input.existingExternalId, url: null, delivery: "draft",
    }),
  });
  const result = await service.sync(1, 132, "juejin", { delivery: "draft" }, { force: true });
  assert.equal(state.publishCalls.length, 1);
  assert.equal(state.publishCalls[0].existingExternalId, "old-draft-id");
  assert.equal(state.publishCalls[0].delivery, "draft");
  assert.equal(result.externalId, "old-draft-id");
  assert.equal(result.delivery, "draft");
});

test("forced Juejin sync without a draft delivery is still refused", async () => {
  const { service, state } = harness({ recordPlatform: "juejin", recordDelivery: "published" });
  await assert.rejects(
    service.sync(1, 132, "juejin", { delivery: "published" }, { force: true }),
    (error) => error.status === 400 && error.code === "FORCE_SYNC_UNSUPPORTED",
  );
  assert.equal(state.publishCalls.length, 0);
});

test("a Juejin article already published cannot be rewritten into a draft in place", async () => {
  const { service, state } = harness({ recordPlatform: "juejin", recordDelivery: "published" });
  await assert.rejects(
    service.sync(1, 132, "juejin", { delivery: "draft" }, { force: true }),
    (error) => error.status === 409 && error.code === "FORCE_SYNC_DELIVERY_MISMATCH",
  );
  // 已发布文章的 external_id 是文章 id，拿去当草稿 id 会改到别的东西上。
  assert.equal(state.publishCalls.length, 0);
});

test("CSDN stops at the provider's real three-saves-per-day budget", async () => {
  const allowed = harness({
    publishedToday: 2,
    alreadySynced: false,
    publishImpl: (input) => ({ platform: input.platform, externalId: "csdn-draft", url: "https://blog.csdn.net/x/article/details/1" }),
  });
  await allowed.service.sync(1, 132, "csdn");
  assert.equal(allowed.state.publishCalls.length, 1);

  const exhausted = harness({ publishedToday: 3, alreadySynced: false });
  await assert.rejects(exhausted.service.sync(1, 132, "csdn"), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "CSDN_DAILY_LIMIT");
    return true;
  });
  assert.equal(exhausted.state.publishCalls.length, 0);
});

test("CSDN daily budget follows Beijing midnight instead of UTC", async () => {
  const { service, state } = harness({
    publishedToday: 0,
    alreadySynced: false,
    now: () => new Date("2026-12-10T18:00:00.000Z"),
    publishImpl: (input) => ({ platform: input.platform, externalId: "csdn-draft", url: "https://blog.csdn.net/x/article/details/1" }),
  });
  await service.sync(1, 132, "csdn");
  assert.deepEqual(state.windows[0], ["2026-12-10T16:00:00.000Z", "2026-12-11T16:00:00.000Z"]);
});

test("a platform quota code survives into the ledger instead of a generic failure", async () => {
  const { service, state } = harness({
    alreadySynced: false,
    publishImpl: () => {
      throw new PlatformPublicationError(429, "CSDN 今日保存数量已达上限（每天 3 篇），请明天再试", false, "CSDN_DAILY_LIMIT");
    },
  });
  await assert.rejects(service.sync(1, 132, "csdn"), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "CSDN_DAILY_LIMIT");
    assert.equal(error.outcomeUnknown, false);
    return true;
  });
  assert.equal(state.record.status, "FAILED");
});

test("source links require explicit opt-in, a public post and a supported destination", async () => {
  for (const [platform, postStatus, includeSourceLink, expected] of [
    ["csdn", 1, true, true], ["juejin", 1, true, true], ["csdn", 1, undefined, false],
    ["wechat_mp", 1, true, false],
  ]) {
    const { service, state } = harness({
      alreadySynced: false, postStatus,
      publishImpl: async () => ({ platform, externalId: "new-id", url: null }),
    });
    await service.sync(1, 132, platform, {}, { includeSourceLink });
    const { content } = state.publishCalls[0].post;
    if (expected) assert.ok(content.endsWith("[阅读原文](https://www.lyraora.com/blog/132)"));
    else assert.equal(content, "正文");
  }
});

test("requested source link blocks nonpublic posts before claiming or delivering", async () => {
  for (const platform of ["csdn", "juejin"]) {
    for (const postStatus of [0, -1]) {
      const { service, state } = harness({ alreadySynced: false, postStatus });
      await assert.rejects(service.sync(1, 132, platform, {}, { includeSourceLink: true }),
        (error) => error.status === 409 && error.code === "SOURCE_POST_NOT_PUBLIC");
      assert.equal(state.record.status, "NONE");
      assert.equal(state.publishCalls.length, 0);
    }
  }
});
