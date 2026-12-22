import assert from "node:assert/strict";
import test from "node:test";
import { ManagedPictureService, pictureFingerprint } from "../.test-build/services/managed-picture-service.js";
import { ContentMcpMapper } from "../.test-build/mappers/content-mcp-mapper.js";
import { handleInternalPublicationRequest } from "../.test-build/controllers/platform-internal-publication-controller.js";

const input = {userId:12, title:"Slides", caption:"Caption", assetIds:[8,3]};
const target = {appId:"wx1", nickname:"Demo"};

test("MCP and Agent share the content key and missing historical receipts never send", async () => {
  const calls = [];
  const content = new ContentMcpMapper({CONTENT_AUTOMATION_SERVICE_URL:"https://content.test",CONTENT_AUTOMATION_SERVICE_TOKEN:"test"},
    async (_,init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({localPostId:7, externalId:"draft",delivery:"draft"});
    });
  let prior = null;
  const service = new ManagedPictureService({pictureTarget:async()=>target}, content, {
    lookup:async (user,app,key) => {
      assert.equal(user,12);
      assert.equal(app,target.appId);
      assert.equal(key.length,36);
      return prior;
    },
  });
  await assert.rejects(service.syncPictureDraft({...input,restoreOnly:true}), {status:404});
  await assert.rejects(service.syncPictureDraft({...input,appId:"changed"}), {status:409});
  assert.equal(calls.length,0);
  assert.equal((await service.syncPictureDraft(input)).localPostId,7);
  await service.syncPictureDraft({...input,previewId:crypto.randomUUID(),appId:"wx1"});
  assert.equal(calls[0].fingerprint,calls[1].fingerprint);
  assert.equal(calls[0].operation,"wechat-picture-v1");
  prior = {externalId:"old",mediaIds:["a","b"]};
  await service.syncPictureDraft({...input,restoreOnly:true});
  assert.equal(calls[2].recoveredDraftId,"old");
});

test("failure after creation carries the local ID through the content adapter", async () => {
  const mapper = new ContentMcpMapper({CONTENT_AUTOMATION_SERVICE_URL:"https://content.test",CONTENT_AUTOMATION_SERVICE_TOKEN:"test"},
    async () => Response.json({code:503,message:"unavailable",data:{localPostId:9,outcomeUnknown:true}},{status:503}));
  await assert.rejects(mapper.managedPicture(input), {status:503,localPostId:9,outcomeUnknown:true});
});

test("the versioned delivery callback uses native pictures and stable retry keys", async () => {
  const calls = [];
  const send = async (previous) => handleInternalPublicationRequest(new Request(
    "https://platform.test/internal/platform-integration/v1/wechat-pictures/deliver", {
      method:"POST",headers:{"x-dinqor-service-token":"test"},
      body:JSON.stringify({userId:12,postId:7,post:{id:7,title:input.title},existingExternalId:previous,
        picture:{appId:"wx1",caption:input.caption,assetIds:input.assetIds}}),
    }), {INTERNAL_SERVICE_TOKEN:"test"},
    {wechat:{syncPicture:async value=>{calls.push(value);return "remote";}}});
  const res = await send();
  assert.equal(res.status,200,await res.clone().text());
  assert.equal((await res.json()).articleType,"newspic");
  assert.deepEqual(calls[0].assetIds,[8,3]);
  assert.equal(calls[0].previewId,await pictureFingerprint(12,"wx1","Slides","Caption",[8,3]));
  await send("remote");
  await send("remote");
  assert.notEqual(calls[1].previewId,calls[0].previewId);
  assert.equal(calls[1].previewId,calls[2].previewId);
});
