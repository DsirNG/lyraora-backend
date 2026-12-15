/** Intent gate for blog/file side-effects (writing-policy.ts). */
import test from "node:test";
import assert from "node:assert/strict";
import { allowsBlogTask } from "../src/services/writing-policy.js";

const H = (...pairs: [string, string][]) => pairs.map(([role, content]) => ({ role, content }));

test("explicit request to publish to the blog is allowed", () => {
  assert.equal(allowsBlogTask(H(["user", "把这篇文章发布到博客"])), true);
});

test("ordinary writing request does not authorise blog/file creation", () => {
  assert.equal(allowsBlogTask(H(["user", "帮我写一篇关于 Rust 所有权的短文"])), false);
  assert.equal(allowsBlogTask(H(["user", "润色这段话"])), false);
});

test("explicit refusal wins", () => {
  assert.equal(allowsBlogTask(H(["user", "不要生成文件，直接给我正文"])), false);
  assert.equal(allowsBlogTask(H(["user", "不用发博客，直接给我内容"])), false);
  assert.equal(allowsBlogTask(H(["user", "no blog please"])), false);
});

test("a bare 'ok' confirms ONLY when the previous assistant message offered a blog/file", () => {
  const offered = H(["user", "写一篇 Go 并发的文章"], ["assistant", "正文如上。需要我把它保存成博客草稿吗？"], ["user", "好的"]);
  assert.equal(allowsBlogTask(offered), true);
  const unrelated = H(["user", "今天天气如何"], ["assistant", "晴，25 度。"], ["user", "好的"]);
  assert.equal(allowsBlogTask(unrelated), false);
});

test("'continue' inherits the authorisation of the previous user turn", () => {
  const h = H(["user", "把这篇发布到博客"], ["assistant", "已创建草稿，是否继续？"], ["user", "继续"]);
  assert.equal(allowsBlogTask(h), true);
});

test("'别发博客' (don't post it) does not authorise", () => {
  assert.equal(allowsBlogTask(H(["user", "别发博客，先给我看看正文"])), false);
});

test("merely discussing blogs does not authorise a blog task", () => {
  assert.equal(allowsBlogTask(H(["user", "我想聊聊博客写作有哪些技巧"])), false);
});

test("English negation ('don't publish this to the blog') does not authorise", () => {
  assert.equal(allowsBlogTask(H(["user", "Please don't publish this to the blog yet"])), false);
});

test("'先别发布到博客，我再看看' does not authorise", () => {
  assert.equal(allowsBlogTask(H(["user", "先别发布到博客，我再看看"])), false);
});
