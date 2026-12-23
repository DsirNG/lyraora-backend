import assert from "node:assert/strict";
import test from "node:test";
import {call,turnFixture} from "./support/turn-fixture.js";
import {readStorybook,storybookTools} from "../src/services/storybook.js";

const scene={narration:"小猫走到湖边。",place:"lake",action:"walk",focus:"moon",light:"day"};
const book={actor:"cat",title:"晨光",language:"zh-CN",scenes:[scene,{...scene,narration:"天亮了。"}]};
test("storybook turns preserve history, scope and unchanged pages",async t=>{
  const {runs,repo,db}=turnFixture(t);
  const service=runs([[call("create_storybook",book)],"绘本已生成。"]);
  let uploads=0;
  const ports={movieRenderer:{render:async()=>new Uint8Array(64)},attachments:{
    upload:async(userId:number,file:{type:string;size:number})=>{
      assert.equal(userId,42);
      assert.equal(file.type,"video/mp4");
      return {id:++uploads,size:file.size};
    }
  }};
  Object.assign(service,ports);
  const turn=await service.claimTurn(42,7,"制作小猫有声绘本",[]);
  await service.executeTurn(42,7,turn,()=>{});
  const first=readStorybook(await repo.latestStorybook(42,7));
  assert.deepEqual(first?.book,book);
  assert.equal(await repo.latestStorybook(99,7),undefined);
  assert.equal(await repo.latestStorybook(42,8),undefined);
  const changed={...scene,light:"night",narration:"月亮升起来了。"};
  const edit=runs([[call("edit_storybook",{base:first!.base,changes:[{page:2,scene:changed}]})],"已修改。"]);
  Object.assign(edit,ports);
  await edit.executeTurn(42,7,await edit.claimTurn(42,7,"把第二幕改成夜晚",[]),()=>{});
  assert.match(JSON.stringify((edit as any).callModel.mock.calls[0].arguments[1]),/晨光/);
  assert.deepEqual(readStorybook(await repo.latestStorybook(42,7))?.book.scenes,[scene,changed]);
  assert.equal(uploads,2);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_message WHERE kind='artifact'").get()?.n,2);
});
test("reject stale edits and unknown scene fields",async()=>{
  const [create,edit]=storybookTools(async()=>({base:2,book}));
  await assert.rejects(edit.execute({} as never,{base:1,title:"Old"}),/stale/);
  await assert.rejects(create.execute({} as never,{...book,scenes:[{...scene,url:"bad"}]}));
});

test("unconfigured video never returns a storyboard as success",async()=>{
  await assert.rejects(storybookTools()[0].execute({} as never,book),/not configured/);
});

test("renderer validates the response before storage",async()=>{
  const {storybookRenderer}=await import("../src/mappers/storybook-renderer.js");
  const config={STORYBOOK_SERVICE_URL:"https://renderer.test",STORYBOOK_SERVICE_TOKEN:"test"};
  const bad=storybookRenderer(config,async()=>new Response("no"));
  await assert.rejects(bad!.render(book,new AbortController().signal),/unavailable/);
  const bytes=new Uint8Array(64);
  bytes.set(new TextEncoder().encode("ftyp"),4);
  const good=storybookRenderer(config,async(_,init)=>{
    assert.equal(new Headers(init?.headers).get("x-dinqor-service-token"),"test");
    return new Response(bytes,{headers:{"content-type":"video/mp4","content-length":"64"}});
  });
  assert.deepEqual(await good!.render(book,new AbortController().signal),bytes);
});
