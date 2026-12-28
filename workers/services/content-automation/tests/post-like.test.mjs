import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handlePostLike } from "../.test-build/controllers/post-like.js";
import { PostLikeService } from "../.test-build/services/post-like.js";
import { D1PostLikes } from "../.test-build/mappers/post-like.js";

test("published post likes are authenticated, unique and scoped to each reader", async t => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec("CREATE TABLE blog_post(id INTEGER PRIMARY KEY,status INTEGER,user_id INTEGER); INSERT INTO blog_post VALUES(1,1,42),(2,0,1),(4,1,1)");
  sql.exec(readFileSync(new URL("../migrations/0028_blog_post_like.sql", import.meta.url),"utf8"));
  const service = new PostLikeService(new D1PostLikes({
    prepare: query => ({ bind: (...args) => () => ({results: sql.prepare(query).all(...args)}) }),
    batch: statements => statements.map(run => run()),
  }));
  async function call(method, user, id=1) {
    const response = await handlePostLike(new Request("https://test/api/blog/posts/"+id+"/like", {
      method, headers: user ? {"x-user-id":String(user)} : {},
    }),service);
    return response.ok ? (await response.json()).data : response.status;
  }
  const base = await call("GET",null,4);
  assert.ok(base.count >= 2 && base.count <= 30);
  assert.equal(base.liked,false);
  assert.deepEqual(await call("PUT",9,4),{count:base.count+1,liked:true});
  assert.deepEqual(await call("DELETE",9,4),base);
  for (const method of ["PUT","DELETE"]) assert.equal(await call(method),401);
  assert.equal(await call("PUT",1,2),404);
  assert.equal(await call("GET",1,3),404);
  for (let i=0;i<2;i++) assert.deepEqual(await call("PUT",1),{count:1,liked:true});
  assert.deepEqual(await call("GET"),{count:1,liked:false});
  assert.deepEqual(await call("PUT",2),{count:2,liked:true});
  for (let i=0;i<2;i++) assert.deepEqual(await call("DELETE",1),{count:1,liked:false});
  assert.deepEqual(await call("GET",2),{count:1,liked:true});
});
