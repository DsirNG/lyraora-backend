import assert from "node:assert/strict";
import test from "node:test";
import { extractActiveBlogPost } from "../.test-build/services/agent-run-service.js";

test("extractActiveBlogPost picks the most recent blog draft or publish postId and ignores query_posts lists", () => {
  const active = extractActiveBlogPost([
    { tool: "create_blog_draft", result: { posts: [{ id: 138, title: "旧草稿" }] } },
    { tool: "update_blog_draft", result: { post: { id: 140, title: "AI 可以替我干活，但别替我做主" } } },
    { tool: "query_posts", result: { posts: [{ id: 140 }, { id: 139 }, { id: 138 }] } },
  ]);
  assert.deepEqual(active, { postId: 140, title: "AI 可以替我干活，但别替我做主" });

  const fromPublish = extractActiveBlogPost([
    { tool: "publish_post", result: { postId: 141, title: "已同步文章" } },
  ]);
  assert.deepEqual(fromPublish, { postId: 141, title: "已同步文章" });

  assert.equal(extractActiveBlogPost([{ tool: "query_posts", result: { posts: [{ id: 140 }] } }]), null);
});
