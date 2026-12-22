import { handleBlogPublicRequest } from "../.test-build/controllers/blog-public-controller.js";
import { D1BlogPublicMapper } from "../.test-build/mappers/d1-blog-public-mapper.js";
import { BlogPublicService } from "../.test-build/services/blog-public-service.js";
import test from "node:test";
import { PlatformIntegrationPublicationMapper } from "../.test-build/mappers/platform-integration-publication-mapper.js";
import { handleBlogMcpRequest } from "../.test-build/controllers/blog-mcp-controller.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { BlogMcpService } from "../.test-build/services/blog-mcp-service.js";
import { BlogManagementService } from "../.test-build/services/blog-management-service.js";
import { BlogPostCreationService } from "../.test-build/services/blog-post-creation-service.js";
import { ExternalPublicationService } from "../.test-build/services/external-publication-service.js";
import { D1BlogManagementMapper } from "../.test-build/mappers/d1-blog-management-mapper.js";
import { D1BlogPostCreationMapper } from "../.test-build/mappers/d1-blog-post-creation-mapper.js";
import { D1ContentPublicationMapper } from "../.test-build/mappers/d1-content-publication-mapper.js";
import { D1BlogMediaMapper } from "../.test-build/mappers/d1-blog-media-mapper.js";

function setup(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const migration of ["0001_publishing", "0003_publication_attempt_leases", "0005_blog_post_create_idempotency",
    "0012_blog_media_assets", "0022_blog_publish_delivery", "0023_article_body_revision"]) {
    sql.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  sql.exec(`INSERT OR IGNORE INTO blog_category(id,name) VALUES ('backend','Blog'),('ai','人工智能');
    INSERT INTO blog_media_asset(id,user_id,url,original_name,size,content_type) VALUES
    (5,1,'https://media.test/a.jpg','a',12,'image/jpeg'),(7,1,'https://media.test/b.jpg','b',16,'image/jpeg')`);
  const db = {
    prepare(query) {
      const s = sql.prepare(query);
      return {bind: (...args) => ({
        first: async () => s.get(...args) ?? null,
        all: async () => ({results: s.all(...args)}),
        run: async () => ({success: true, meta: s.run(...args)}),
      })};
    },
    batch: async statements => Promise.all(statements.map(s => s.run())),
  };
  const calls = [];
  const management = new BlogManagementService(new D1BlogManagementMapper(db), {});
  const publication = new ExternalPublicationService(new D1ContentPublicationMapper(db), {}, {
    async publish(input) {
      calls.push(input);
      if (calls.length === 1) throw new Error("offline");
      return { platform: "wechat_mp", delivery: "draft", externalId: "wx" + calls.length, url: null };
    },
  });
  const mcp = new BlogMcpService(new BlogPostCreationService(new D1BlogPostCreationMapper(db), {}),
    management, new D1BlogMediaMapper(db), publication);
  return { mcp, management, publication, calls, sql, db };
}

const input = {categoryId:"ai",tags:["生成式AI"],title: "Slides", caption: "Example", appId: "wx123", fingerprint: crypto.randomUUID(), assetIds: [7,5]};

test("failed delivery retains a single owner-scoped draft, retries preserve image order and link updates are fenced", async t => {
  const { mcp, management, publication, calls } = setup(t);
  await assert.rejects(mcp.picture(2, input), {status: 404});
  const failed = await mcp.picture(1, input);
  assert.equal(failed.status, 503);
  const id = failed.localPostId;
  const local = await management.findMine(1, id);
  assert.equal(local.category, "ai");
  assert.deepEqual(local.tags, ["生成式AI"]);
  assert.equal(local.status, 0);
  assert.equal(local.postType, "picture");
  assert.equal(local.wechatMpStatus, "FAILED");
  assert.deepEqual(local.images, ["https://media.test/b.jpg", "https://media.test/a.jpg"]);
  assert.equal((await mcp.picture(1, input)).localPostId, id);
  assert.equal((await mcp.picture(1, input)).externalId, "wx2");
  assert.equal(calls.length, 2);
  assert.equal((await management.listMine(1,null,"",1,10)).total, 1);
  assert.equal((await management.findMine(1,id)).platformSync[0].kind, "draft");
  await publication.sync(1,id,"wechat_mp",{},{force:true});
  assert.deepEqual(calls[2].picture, {appId:"wx123",caption:"Example",assetIds:[7,5]});
  const link = {wechatExternalId:"wx3",wechatPublishedUrl:"https://mp.weixin.qq.com/s/abc"};
  await assert.rejects(management.update(2,id,link));
  await assert.rejects(management.update(1,id,{...link,wechatExternalId:"wx2"}), {status:409});
  await assert.rejects(management.update(1,id,{...link,wechatPublishedUrl:"https://mp.weixin.qq.com.evil.test/s/abc"}), {status:400});
  const linked = await management.update(1,id,link);
  assert.equal(linked.status,0);
  assert.equal(linked.platformSync[0].kind,"published");
  assert.equal(linked.platformSync[0].url,link.wechatPublishedUrl);
  await assert.rejects(publication.sync(1,id,"wechat_mp",{},{force:true}), {status:409});
  assert.equal(calls.length,3);
});

test("the internal contract preserves the local ID on provider errors", async t => {
  const {mcp} = setup(t);
  const response = await handleBlogMcpRequest(new Request("https://content.test/internal/platform-integration/mcp/blog", {
    method:"POST",body:JSON.stringify({...input,userId:1,operation:"wechat-picture-v1"}),
  }),mcp);
  assert.equal(response.status,503);
  assert.equal((await response.json()).data.localPostId,1);
});

test("native posts bypass the ordinary article endpoint", async () => {
  let request;
  const mapper = new PlatformIntegrationPublicationMapper({
    PLATFORM_INTEGRATION_SERVICE_URL:"https://platform.test", PLATFORM_INTEGRATION_SERVICE_TOKEN:"test",
    PLATFORM_INTEGRATION_SERVICE:{fetch:async (url,init)=>{
      request = new Request(url,init);
      return Response.json({platform:"wechat_mp",articleType:"newspic",externalId:"media",delivery:"draft"});
    }},
  });
  const picture = {appId:"wx123",caption:"Caption",assetIds:[7,5]};
  await mapper.publish({userId:1,postId:3,platform:"wechat_mp",picture,post:{id:3,title:"Slides"}});
  assert.equal(new URL(request.url).pathname,"/internal/platform-integration/v1/wechat-pictures/deliver");
  assert.deepEqual((await request.json()).picture,picture);
});

test("manual picture drafts use native delivery and explicit postId reuses the owned post", async t => {
  const {mcp,management,publication,calls,sql} = setup(t);
  const key = "1/2026/12/" + crypto.randomUUID() + ".jpg";
  sql.prepare("UPDATE blog_media_asset SET stored_name=? WHERE id=7").run(key);
  const manual = await mcp.create(1, {categoryId:"frontend",title:"Slides", publish:false, content:
    "<!-- post_type: picture -->\n![](https://oss.test/photos/" + key + "?signature=short)\n![](https://media.test/a.jpg)\nExample"});
  await assert.rejects(mcp.picture(1,{...input,postId:999}),{status:404});
  await assert.rejects(mcp.picture(1,{...input,postId:manual.id,title:"Other"}),{status:409});
  await assert.rejects(mcp.picture(1,{...input,postId:manual.id,assetIds:[5,7]}),{status:409});
  assert.equal(calls.length,0);
  await assert.rejects(publication.sync(1,manual.id,"wechat_mp"),{status:503});
  assert.deepEqual(calls[0].picture.assetIds,[7,5]);
  const linked = await mcp.picture(1,{...input,postId:manual.id});
  assert.equal(linked.localPostId,manual.id);
  assert.equal((await management.findMine(1,manual.id)).category,"frontend");
  assert.equal(linked.externalId,"wx2");
  assert.equal((await management.listMine(1,null,"",1,10)).total,1);
  assert.equal(calls[1].picture.appId,"wx123");
});

test("manual backfill cannot replace an active claim, change receipt or downgrade a publication", async t => {
  const {mcp,management,sql} = setup(t);
  const post = await mcp.create(1,{categoryId:"ai",title:"Example",content:"Text",publish:false});
  const link = {platform:"wechat_mp",externalId:"wx1",delivery:"published",url:"https://mp.weixin.qq.com/s/abc"};
  await assert.rejects(management.markPlatformSynced(1,post.id,{...link,url:"https://fake.test/s/abc"}),{status:400});
  await management.markPlatformSynced(1,post.id,link);
  await assert.rejects(management.markPlatformSynced(1,post.id,{...link,externalId:"new"}),{status:409});
  await assert.rejects(management.markPlatformSynced(1,post.id,{...link,url:null,delivery:"draft"}),{status:409});
  sql.exec("UPDATE blog_publish_record SET status='PENDING',attempt_token='active',delivery=NULL");
  await assert.rejects(management.markPlatformSynced(1,post.id,link),{status:409});
  assert.equal(sql.prepare("SELECT attempt_token FROM blog_publish_record").get().attempt_token,"active");
});

test("restoring a receipt persists a draft without publishing or creating a second post", async t => {
  const {mcp,calls,management} = setup(t);
  const recovered = {...input, recoveredDraftId:"history"};
  const result = await mcp.picture(1, recovered);
  assert.equal(result.externalId,"history");
  assert.equal((await mcp.picture(1,recovered)).localPostId,result.localPostId);
  assert.equal((await management.findMine(1,result.localPostId)).wechatMpSynced,true);
  assert.equal(calls.length,0);
});

test("only admins can add categories, duplicates and invalid IDs are rejected", async t => {
  const {db, mcp, calls} = setup(t);
  const service = new BlogPublicService(new D1BlogPublicMapper(db), {});
  const add = async (role, id="robotics", name="机器人") => (await handleBlogPublicRequest(
    new Request("https://test/api/admin/blog/categories", {method:"POST",
      headers:role ? {"x-user-id":"1","x-user-role":role} : {},body:JSON.stringify({id,name})}),service)).status;
  assert.equal(await add(),401);
  assert.equal(await add("USER"),403);
  assert.equal(await add("ADMIN","all"),400);
  for (const categoryId of [undefined," ", "robotics"]) {
    await assert.rejects(mcp.picture(1,{...input,categoryId}),{status:400});
  }
  assert.equal(calls.length,0);
  assert.equal(await add("ADMIN"),200);
  assert.equal(await add("ADMIN","robotics","Other"),409);
  assert.equal(await add("ADMIN","other"),409);
  await mcp.picture(1,{...input,categoryId:"robotics"});
  assert.equal(calls.length,1);
});
