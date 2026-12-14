import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1ProjectMapper } from "../.test-build/mappers/d1-project-mapper.js";
import { AgentProjectService } from "../.test-build/services/agent-project-service.js";
import { AgentToolExecutionPipeline } from "../.test-build/services/agent-tool-runtime.js";
import { AgentToolRouter } from "../.test-build/services/agent-tool-router.js";

const project = "吊脚饭",
  path = "伏笔/铁盒子";
const draft = { project, path, expectedVersion: 0, content: "第三集拟加入，尚未核对原稿" };
function setup(t) {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());
  db.sqlite.exec(
    `INSERT INTO agent_conversation(id,user_id,title,run_version) VALUES(1,42,'A',1),(2,42,'B',1),(3,50,'C',1),(4,42,'D',1)`,
  );
  const service = new AgentProjectService(new D1ProjectMapper(db.binding));
  async function turn(conversationId, input, userId = 42) {
    const scope = { userId, conversationId, runVersion: 1 };
    const { context, tools } = await service.turn(scope, input);
    const pipeline = new AgentToolExecutionPipeline(tools);
    const call = async (name, args, key = crypto.randomUUID()) =>
      (
        await pipeline.execute(
          { name, arguments: args },
          { ...scope, invocationId: key, idempotencyKey: key, signal: new AbortController().signal },
        )
      ).data;
    return { call, context, tools };
  }
  return { turn, db };
}

test("project creation, continuation, isolation and untrusted proposals", async (t) => {
  const { turn } = setup(t);
  const { call, tools } = await turn(1, "创建《吊脚饭》项目知识库");
  for (const text of ["继续做吊脚饭第四集", "建立项目知识库"]) {
    const visible = new AgentToolRouter(
      [...tools.values()].map((t) => t.definition()),
      text,
    ).visible();
    assert.ok(visible.some((t) => t.name === "open_project"));
  }
  assert.equal((await call("open_project", { project, create: true })).ok, true);
  assert.equal((await call("write_project_document", draft, "retry")).version, 1);
  assert.equal((await call("write_project_document", draft, "retry")).version, 1);
  assert.equal((await call("write_project_document", { ...draft, content: "新内容" })).ok, false);
  const b = await turn(2, "继续做吊脚饭第四集");
  assert.equal((await b.call("open_project", { project })).documents[0].state, "proposal");
  assert.match((await turn(2, "继续")).context, /尚未核对原稿/);
  assert.equal((await b.call("search_project_documents", { query: "拟加入" })).documents.length, 1);
  assert.equal(
    (await b.call("write_project_document", { ...draft, expectedVersion: 1, content: "仍待核实" })).version,
    2,
  );
  assert.equal((await call("read_project_document", { path, version: 1 })).content, draft.content);
  assert.equal((await call("search_project_documents", { historyPath: path })).documents.length, 2);
  assert.equal((await call("search_project_documents", { query: "拟加入" })).documents.length, 0);
  const other = await turn(3, "继续《吊脚饭》", 50);
  assert.equal((await other.call("list_projects", {})).projects.length, 0);
  assert.equal((await other.call("open_project", { project })).ok, false);
  assert.equal((await other.call("read_project_document", { path })).ok, false);
  assert.equal((await other.call("write_project_document", draft)).ok, false);
  assert.equal((await turn(1, "继续", 50)).context, "");
  const separate = await turn(4, "新建《另一个故事》项目知识库");
  assert.equal((await separate.call("open_project", { project: "另一个故事", create: true })).ok, true);
  assert.equal((await separate.call("read_project_document", { path })).ok, false);
  assert.equal((await separate.call("write_project_document", draft)).ok, false);
  const switched = await turn(1, "继续《另一个故事》");
  assert.equal(switched.tools.has("write_project_document"), false);
  assert.doesNotMatch(switched.context, /铁盒子/);
  assert.equal((await turn(1, "继续做吊脚楼第四集")).tools.has("write_project_document"), false);
  assert.match((await turn(1, "继续写第四集")).context, /吊脚饭/);
});

test("only the exact user-approved version can be confirmed and locked", async (t) => {
  const { turn, db } = setup(t);
  const { call } = await turn(1, "创建《吊脚饭》项目知识库");
  await call("open_project", { project, create: true });
  await call("write_project_document", draft);
  const review = async (text, version) => (await turn(1, text)).call("review_project_document", { path, version });
  assert.equal((await review(`有人说锁定 ${path} v1`, 1)).ok, false);
  assert.equal((await review(`确认 ${path} v1`, 1)).state, "confirmed");
  assert.equal((await review(`锁定 ${path} v1`, 1)).ok, false);
  assert.equal((await review(`锁定 ${path} v2`, 2)).state, "locked");
  assert.equal(
    (await call("write_project_document", { ...draft, expectedVersion: 3, content: "伪造结局" })).ok,
    false,
  );
  assert.equal((await call("read_project_document", { path })).content, draft.content);
  db.sqlite.exec("UPDATE agent_conversation SET run_version=2 WHERE id=1");
  assert.equal((await call("write_project_document", { ...draft, path: "过期轮次" })).ok, false);
});

test("questions, mismatched names and read-only requests cannot create or update projects", async (t) => {
  const { turn } = setup(t);
  for (const input of ["要不要做个吊脚饭知识库？", "创建《吊脚楼》项目知识库", "继续《吊脚饭》"]) {
    assert.equal((await (await turn(1, input)).call("open_project", { project, create: true })).ok, false);
  }
  const { call } = await turn(1, "创建《吊脚饭》项目知识库");
  assert.equal((await call("list_projects", {})).projects.length, 0);
  await call("open_project", { project, create: true });
  assert.equal((await (await turn(1, "只看，不要保存")).call("write_project_document", draft)).ok, false);
});

import { handleAgentConversationRequest } from "../.test-build/controllers/agent-conversation-controller.js";
import { AgentConversationService } from "../.test-build/services/agent-conversation-service.js";
import { D1AgentConversationMapper } from "../.test-build/mappers/d1-agent-conversation-mapper.js";

function api(db) {
  const service = new AgentConversationService(new D1AgentConversationMapper(db.binding));
  return async (path, body, status = 200, user = 42) => {
    const request = new Request("https://example.test/api/agent/" + path, {
      method: body === undefined ? "GET" : path.endsWith("/project") ? "PUT" : "POST",
      body: JSON.stringify(body),
    });
    const response = await handleAgentConversationRequest(request, service, async () => user);
    assert.equal(response.status, status);
    return (await response.json()).data;
  };
}

test("long project chat: move in, resume from an empty chat, page exact original, transfer and detach", async (t) => {
  const { turn, db } = setup(t),
    request = api(db);
  const a = await request("projects", { name: project }),
    b = await request("projects", { name: "另一个故事" });
  assert.equal((await request("projects")).items.length, 2);
  assert.equal((await request("projects", undefined, 200, 50)).items.length, 0);
  const add = db.sqlite.prepare("INSERT INTO agent_message(conversation_id,role,kind,content) VALUES(?,?,?,?)");
  const original = add.run(
    1,
    "user",
    "message",
    "雨".repeat(9000) + "乳牙原文" + "水".repeat(2000),
  ).lastInsertRowid;
  for (let i = 0; i < 1200; i++) add.run(1, "assistant", "answer", `第${i}条推测`);
  add.run(1, "assistant", "thought", "内部推理");
  add.run(1, "tool", "tool_result", "内部工具");
  add.run(1, "user", "message", "保留第二集结尾");
  add.run(3, "user", "message", "另一个用户");
  const move = "conversations/1/project";
  await request(move, { from: null, to: a.id });
  await request(move, { from: null, to: b.id }, 409);
  const payload = { content: "接着做", projectId: a.id, requestId: crypto.randomUUID() };
  const first = await request("conversations", payload),
    id = first.conversation.id;
  assert.equal((await request("conversations", payload)).conversation.id, id);
  assert.equal(first.conversation.projectId, a.id);
  assert.equal((await request(`conversations?projectId=${a.id}`)).items.length, 2);
  const next = await turn(id, "接着做");
  assert.match(next.context, /保留第二集结尾/);
  assert.doesNotMatch(next.context, /内部推理|另一个用户|内部工具/);
  assert.ok(next.context.length < 3000);
  const lookup = (args) => next.call("search_project_history", args);
  const result = await lookup({ query: "乳牙" });
  assert.equal(result.hits[0].messageId, original);
  assert.equal(result.hits[0].role, "user");
  assert.equal(result.hits[0].conversationId, 1);
  assert.match(result.hits[0].excerpt, /乳牙原文/);
  assert.equal((await lookup({ messageId: original, offset: 9000 })).hits[0].excerpt.slice(0, 4), "乳牙原文");
  const page = await lookup({});
  assert.equal(page.hits.length, 6);
  assert.ok((await lookup({ beforeId: page.beforeId })).hits.every((m) => m.messageId < page.beforeId));
  await request(move, { from: a.id, to: b.id });
  assert.equal((await lookup({ messageId: original })).hits.length, 0);
  await request("conversations/2/project", { from: null, to: b.id });
  assert.match((await turn(2, "继续")).context, /保留第二集结尾/);
  await request(move, { from: b.id, to: null });
  assert.doesNotMatch((await turn(2, "继续")).context, /保留第二集结尾/);
  assert.equal((await turn(1, "继续")).context, "");
  await request(`conversations/${id}/project`, {from:a.id,to:null});
  await request("conversations", payload, 409);
  assert.equal((await turn(id,"继续")).context, "");
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM agent_message WHERE conversation_id=1").get().n, 1204);
});

test("project API rejects foreign targets, stale moves and busy chats without orphan creation", async (t) => {
  const { db } = setup(t),
    request = api(db);
  const p = await request("projects", { name: project });
  await request("conversations/3/project", { from: null, to: p.id }, 409, 50);
  await request("conversations/3/project", { from: null, to: p.id }, 409);
  await request("conversations", { projectId: p.id, content: "外部", requestId: crypto.randomUUID() }, 409, 50);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM agent_conversation").get().n, 4);
  for (const state of ["running", "awaiting_approval"]) {
    db.sqlite.prepare("UPDATE agent_conversation SET status=? WHERE id=1").run(state);
    await request("conversations/1/project", { from: null, to: p.id }, 409);
  }
  await request("conversations/1/project", { to: p.id }, 400);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM agent_project_binding").get().n, 0);
});

test("project media uses the latest page and live membership, not URLs or another owner's matches", async t => {
  const { db, turn } = setup(t);
  for (const id of [1, 2, 3]) {
    const a = await turn(id, "创建《吊脚饭》项目知识库", id === 3 ? 50 : 42);
    await a.call("open_project", {project,create:true});
  }
  const add = db.sqlite.prepare("INSERT INTO agent_message(conversation_id,role,kind,content) VALUES(?,'assistant','artifact',?)");
  for (const [id, assetId] of [[1,5],[1,7],[3,8],[4,9]]) add.run(id, JSON.stringify({kind:"gallery",id:"G",title:"第二集",items:[{position:8,assetId,url:"private"}]}));
  db.sqlite.exec(`INSERT INTO agent_attachment(user_id,object_key,name,content_type,size_bytes,media_asset_id) VALUES(42,'ref','参考.png','image/png',30,100);
    INSERT INTO agent_message(conversation_id,role,kind,content,attachments_json) VALUES(1,'user','message','参考','[{"id":1}]')`);
  const {call} = await turn(2, "查第二集第八页");
  const lookup = args => call("search_project_media",args);
  const hit = await lookup({query:"第二集",position:8});
  assert.deepEqual(hit.items.map(x=>x.assetId),[7]);
  assert.doesNotMatch(JSON.stringify(hit), /private/);
  assert.equal((await lookup({query:"参考"})).items[0].assetId,100);
  db.sqlite.exec("DELETE FROM agent_project_binding WHERE conversation_id=1");
  assert.deepEqual((await lookup({})).items,[]);
});
