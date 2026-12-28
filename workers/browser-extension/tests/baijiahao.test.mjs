import test from "node:test";
import assert from "node:assert/strict";
import { syncBaijiahao } from "../adapters/htmlPlatforms.js";

test("Baijiahao uses longer deadlines and never retries an ambiguous draft save", async (t) => {
  globalThis.chrome = {};
  t.after(() => { delete globalThis.chrome; });
  const times = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    times.push(ms);
    if (times.length === 3) fn();
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("appinfo")) return Response.json({data:{user:{userid:1}}});
    if (url.includes("rc/edit")) return new Response('window.__BJH__INIT__AUTH__="test"');
    options.signal.throwIfAborted();
    return Response.json({errno:0, ret:{article_id:123}});
  });
  await assert.rejects(syncBaijiahao({title:"demo"}), /保存百家号草稿请求超时（60秒）/);
  assert.deepEqual(times, [30000, 30000, 60000]);
  assert.equal((await syncBaijiahao({title:"demo"})).draftId, "123");
});
