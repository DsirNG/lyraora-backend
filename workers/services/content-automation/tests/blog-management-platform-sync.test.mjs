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

test("回填同步关联写入同一条成功记录，重复回填只更新不新增", async () => {
  const seen = [];
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          seen.push({ sql, values });
          return { async run() { return { success: true, meta: { changes: 1 } }; } };
        },
      };
    },
  };
  const mapper = new D1BlogManagementMapper(db);
  const linked = await mapper.linkPlatformSync(7, 158, {
    platform: "wechat_mp", externalId: "media-1", url: "https://mp.weixin.qq.com/s/example", delivery: "published",
  }, "2026-12-21T05:20:00.000Z");
  assert.equal(linked, true);
  assert.match(seen[0].sql, /INSERT INTO blog_publish_record/);
  assert.match(seen[0].sql, /ON CONFLICT\(task_id, platform\) DO UPDATE/);
  assert.match(seen[0].sql, /'SUCCEEDED'/);
  // task_id 用文章 ID 负值，与真实同步记录同键；属主守卫在 WHERE EXISTS 里。
  assert.deepEqual(seen[0].values.slice(0, 6),
    [-158, 7, "wechat_mp", "media-1", "https://mp.weixin.qq.com/s/example", "published"]);
  assert.deepEqual(seen[0].values.slice(-2), [158, 7]);
});

test("markPlatformSynced 校验平台与链接，并按平台给默认形态", async () => {
  const { BlogManagementService } = await import("../.test-build/services/blog-management-service.js");
  const links = [];
  const repository = {
    async findById(postId) { return { id: postId, userId: 7, contentInline: "正文", contentObjectKey: null, coverImage: null, tags: [] }; },
    async findMine(userId, postId) {
      return {
        id: postId, userId, title: "贴图", summary: null, contentInline: "正文", contentObjectKey: null,
        category: "ai", categoryName: "人工智能", coverImage: null, tags: [], author: null, date: null,
        readTime: null, tips: null, views: 0, status: 1, csdnSynced: false, juejinSynced: false,
        wechatMpSynced: true, platformSync: [],
      };
    },
    async linkPlatformSync(userId, postId, link) { links.push({ userId, postId, link }); return true; },
  };
  const service = new BlogManagementService(repository, { async read() { return ""; } });
  const post = await service.markPlatformSynced(7, 158, { platform: "wechat_mp", externalId: "media-1" });
  assert.equal(post.wechatMpSynced, true);
  assert.deepEqual(links[0].link, { platform: "wechat_mp", externalId: "media-1", url: null, delivery: "draft" });

  await assert.rejects(service.markPlatformSynced(7, 158, { platform: "douyin", externalId: "x" }), /不支持的同步平台/);
  await assert.rejects(service.markPlatformSynced(7, 158, { platform: "wechat_mp", externalId: " " }), /站外产物标识/);
  await assert.rejects(
    service.markPlatformSynced(7, 158, { platform: "wechat_mp", externalId: "m", url: "javascript:alert(1)" }),
    /http\/https/,
  );
  await assert.rejects(service.markPlatformSynced(8, 158, { platform: "wechat_mp", externalId: "m" }), /无权操作/);
});
