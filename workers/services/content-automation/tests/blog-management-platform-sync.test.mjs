import assert from "node:assert/strict";
import test from "node:test";
import { D1BlogManagementMapper } from "../.test-build/mappers/d1-blog-management-mapper.js";

function stubDb(row) {
  return {
    prepare() {
      return {
        bind() {
          return {
            async first() { return { count: 1 }; },
            async all() { return { results: [row] }; },
          };
        },
      };
    },
  };
}

const row = {
  id: 142, title: "说好只有你懂我", summary: null, contentInline: null, contentObjectKey: null,
  category: null, categoryName: null, coverImage: null, userId: 1, author: null, date: null,
  publishedAt: null, readTime: null, tips: null, views: 0, status: 1,
  csdnSynced: 1, juejinSynced: 1, wechatMpSynced: 1, tagsRaw: null,
  publishRecords: JSON.stringify([
    { id: 259, platform: "csdn", externalId: "172228436", url: "https://blog.csdn.net/tuse101/article/details/172228436" },
    { id: 258, platform: "juejin", externalId: "7717230298149453878", url: "https://juejin.cn/post/7717230298149453878" },
    { id: 256, platform: "wechat_mp", externalId: "media-id", url: null },
  ]),
};

test("文章列表给出每个平台同步产物的真实形态", async () => {
  const mapper = new D1BlogManagementMapper(stubDb(row));
  const page = await mapper.listMine(1, null, "", 1, 10);
  // CSDN 保存即公开、掘金直接发布、公众号只进草稿箱 —— 形态错了用户会以为还能去草稿里找。
  assert.deepEqual(
    page.records[0].platformSync.map((item) => [item.platform, item.kind]),
    [["csdn", "published"], ["juejin", "published"], ["wechat_mp", "draft"]],
  );
  assert.equal(page.records[0].platformSync[0].externalId, "172228436");
});

test("同一平台只保留最新一条成功记录", async () => {
  const duplicated = {
    ...row,
    publishRecords: JSON.stringify([
      { id: 200, platform: "csdn", externalId: "old", url: null },
      { id: 259, platform: "csdn", externalId: "new", url: null },
    ]),
  };
  const mapper = new D1BlogManagementMapper(stubDb(duplicated));
  const page = await mapper.listMine(1, null, "", 1, 10);
  assert.deepEqual(page.records[0].platformSync.map((item) => item.externalId), ["new"]);
});
