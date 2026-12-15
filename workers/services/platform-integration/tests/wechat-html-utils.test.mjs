import assert from "node:assert/strict";
import test from "node:test";
import { stripWechatHtmlToMarkdown, stripWechatOnlyBlocks } from "../.test-build/mappers/wechat-html-utils.js";

test("stripWechatOnlyBlocks removes data-wechat-only sections including nested tags while preserving code fences", () => {
  const input = [
    "开头段落。",
    "",
    '<section data-wechat-only="1"><section style="padding:8px;">点个在看吧</section></section>',
    "",
    "```html",
    '<section data-wechat-only="1">示例代码保留</section>',
    "```",
    "",
    "结尾段落。",
  ].join("\n");

  const output = stripWechatOnlyBlocks(input);
  assert.doesNotMatch(output, /点个在看吧/);
  assert.match(output, /开头段落。/);
  assert.match(output, /结尾段落。/);
  assert.match(output, /<section data-wechat-only="1">示例代码保留<\/section>/);
});

test("stripWechatHtmlToMarkdown converts safe WeChat inline HTML back to clean Markdown for Juejin", () => {
  const input = [
    '<section data-wechat-only="1"><p>公众号专属引导</p></section>',
    "",
    '<section style="color:#303238;"><p style="font-size:18px;font-style:italic;">第一句。<br/>第二句，包含<span style="color:#dc2626;"><strong>重点词</strong></span>。</p></section>',
    "",
    "```html",
    '<p style="color:red;">code block untouched</p>',
    "```",
  ].join("\n");

  const md = stripWechatHtmlToMarkdown(input);
  const [prose] = md.split("```html");
  assert.doesNotMatch(prose, /公众号专属引导|<section|<p |<span|style=/);
  assert.match(prose, /第一句。\n第二句，包含\*\*重点词\*\*。/);
  assert.match(md, /<p style="color:red;">code block untouched<\/p>/);
});
