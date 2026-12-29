import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1AdminConversationMapper } from "../.test-build/mappers/d1-admin-conversation-mapper.js";
import { AdminConversationService, redactDiagnostic } from "../.test-build/services/admin-conversation-service.js";
import { handleAdminConversationRequest } from "../.test-build/controllers/admin-conversation-controller.js";

test("admin conversation list filters owners, literal titles and statuses without exposing credentials or changing conversations", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite.exec(`INSERT INTO agent_conversation(id,user_id,title,status,error_message,share_token) VALUES
      (1,3,'Article review','ready',NULL,'NEVER_SHARE'),
      (2,4,'Other owner','running',NULL,NULL),
      (3,3,'Article 100%_review','failed','Bearer NEVER_ERROR',NULL),
      (4,5,'Bearer NEVERTITLE','awaiting_approval',NULL,NULL);
      INSERT INTO agent_message(conversation_id,role,kind,content) VALUES
      (1,'user','message','NEVER_MESSAGE'),(1,'assistant','answer','NEVER_REPLY');`);
    const before = db.sqlite.prepare("SELECT * FROM agent_conversation ORDER BY id").all();
    const service = new AdminConversationService(new D1AdminConversationMapper(db.binding));
    const read = suffix => handleAdminConversationRequest(new Request(`https://test/api/admin/agent-conversations${suffix}`, {
      headers: { "x-user-id": "8", "x-user-role": "ADMIN" },
    }), service);
    const response = await read("?userId=3&size=1");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { data } = await response.json();
    assert.deepEqual([data.total, data.page, data.size], [2,1,1]);
    assert.deepEqual(data.records.map(row => row.id), [3]);
    assert.equal(data.records[0].errorMessage, "Bearer [REDACTED]");
    const second = (await (await read("?userId=3&size=1&page=2")).json()).data;
    assert.deepEqual(second.records.map(row => row.id), [1]);
    assert.equal(second.records[0].messageCount, 2);
    const filtered = (await (await read("?userId=3&keyword=ARTICLE&status=ready")).json()).data;
    assert.deepEqual(filtered.records.map(row => row.id), [1]);
    for (const keyword of ["%", "_"]) {
      const literal = (await (await read(`?keyword=${encodeURIComponent(keyword)}`)).json()).data;
      assert.deepEqual(literal.records.map(row => row.id), [3]);
    }
    for (const suffix of ["?userId=999", "?page=2&size=50", `?keyword=${encodeURIComponent("' OR 1=1 --")}`]) {
      const empty = (await (await read(suffix)).json()).data;
      assert.deepEqual(empty.records, []);
      if (!suffix.includes("page=")) assert.equal(empty.total, 0);
    }
    const all = (await (await read("")).json()).data;
    assert.equal(all.total, 4);
    assert.deepEqual(all.records.map(row => row.id), [4,3,2,1]);
    for (const secret of ["NEVER_SHARE", "NEVER_ERROR", "NEVERTITLE", "NEVER_MESSAGE", "NEVER_REPLY", "shareToken", "planJson"]) {
      assert.equal(JSON.stringify(all).includes(secret), false);
    }
    assert.deepEqual(db.sqlite.prepare("SELECT * FROM agent_conversation ORDER BY id").all(), before);
  } finally { db.close(); }
});

test("admin conversation list rejects non-admins, writes and invalid filters before reading data", async () => {
  let called = false;
  const service = { list: async () => { called = true; throw new Error("unavailable"); } };
  const request = (suffix="", role="ADMIN", method="GET") => new Request(`https://test/api/admin/agent-conversations${suffix}`, {
    method, headers: role ? { "x-user-id": "8", "x-user-role": role } : {},
  });
  assert.equal((await handleAdminConversationRequest(request("", ""), service)).status, 401);
  assert.equal((await handleAdminConversationRequest(request("", "USER"), service)).status, 403);
  assert.equal((await handleAdminConversationRequest(request("", "ADMIN", "POST"), service)).status, 405);
  for (const suffix of [
    "?userId=0", "?userId=-1", "?userId=", "?userId=abc", "?userId=9007199254740992",
    "?page=0", "?page=10001", "?page=1e3", "?size=0", "?size=51", "?status=unknown",
    `?keyword=${"x".repeat(101)}`,
  ]) assert.equal((await handleAdminConversationRequest(request(suffix), service)).status, 400, suffix);
  assert.equal(called, false);
  const response = await handleAdminConversationRequest(request(), service);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 503);
});

test("admin diagnostics read another owner's messages with stable cursors, tool pairing and redaction", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite.exec(`INSERT INTO agent_conversation(id,user_id,title,share_token) VALUES(275,3,'Support case','NEVER_RETURN_SHARE_TOKEN'),(276,4,'Other case',NULL);
      INSERT INTO agent_message(id,conversation_id,run_version,role,kind,content,invocation_id) VALUES
      (1,275,1,'user','message','Make the article shorter',NULL),
      (2,275,1,'assistant','answer','I will shorten it',NULL),
      (3,275,1,'tool','tool_result','{"authorization":"Bearer SECRET","api_key":"HIDDEN","nested":{"refresh_token":"HIDDEN"}}','call-1'),
      (4,276,1,'user','message','OTHER_PRIVATE',NULL);
      INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,result_json,status)
      VALUES(275,1,'call-1','read_article','{"id":17}','{"ok":true}','SUCCEEDED');
      INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(275,1,'tool_end','{"invocationId":"call-1"}');`);
    const service = new AdminConversationService(new D1AdminConversationMapper(db.binding));
    const request = (suffix = "", role = "ADMIN", method = "GET") => new Request(`https://test/api/admin/agent-conversations/275${suffix}`, {
      method, headers: role ? { "x-user-id": "8", "x-user-role": role } : {},
    });
    assert.equal((await handleAdminConversationRequest(request("", ""), service)).status, 401);
    assert.equal((await handleAdminConversationRequest(request("", "USER"), service)).status, 403);
    assert.equal((await handleAdminConversationRequest(request("", "ADMIN", "POST"), service)).status, 405);
    for (const suffix of ["?pageOnly=1", "?limit=51", "?afterId=-1", "?untilId=1e3", "?section=other", "?limit=0", "?afterId=9007199254740992"])
      assert.equal((await handleAdminConversationRequest(request(suffix), service)).status, 400);
    db.sqlite.exec(`INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES
      (276,1,'delta','OTHER_PRIVATE'),(275,2,'delta','Bearer SECRET'),(275,2,'delta','NEWER')`);
    const exportResponse = await handleAdminConversationRequest(request("?section=events&afterId=1&untilId=3&pageOnly=1"), service);
    const exported = (await exportResponse.json()).data;
    assert.equal(exported.counts, undefined);
    assert.deepEqual(exported.records.map(r => r.id), [3]);
    assert.equal(exported.records[0].data_content, "Bearer [REDACTED]");
    const response = await handleAdminConversationRequest(request("?limit=1"), service);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { data } = await response.json();
    assert.equal(data.conversation.userId, 3);
    assert.equal(data.counts.messages, 3);
    assert.equal(data.records[0].content, "Make the article shorter");
    assert.equal(data.nextAfterId, 1);
    db.sqlite.exec(`INSERT INTO agent_message(id,conversation_id,role,kind,content) VALUES(5,275,'user','message','ARRIVED_LATER');`);
    const page = await service.inspect(275, { section: "messages", afterId: 1, untilId: data.upperIds.messages, limit: 50 });
    assert.equal(page.records.length, 2);
    const serialized = JSON.stringify(page);
    for (const secret of ["SECRET", "HIDDEN", "OTHER_PRIVATE", "ARRIVED_LATER", "NEVER_RETURN_SHARE_TOKEN"]) assert.equal(serialized.includes(secret), false);
    assert.ok(serialized.includes("REDACTED"));
    const tools = await service.inspect(275, { section: "invocations", afterId: 0, untilId: null, limit: 50 });
    assert.equal(tools.records[0].invocationId, "call-1");
    assert.equal(tools.records[0].result_json, '{"ok":true}');
    const events = await service.inspect(275, { section: "events", afterId: 0, untilId: null, limit: 50 });
    assert.equal(events.records[0].eventType, "tool_end");
    db.sqlite.prepare("INSERT INTO agent_message(conversation_id,role,kind,content) VALUES(275,'user','message',?)").run("x".repeat(70000));
    const large = await service.inspect(275, { section: "messages", afterId: 5, untilId: null, limit: 50 });
    assert.equal(large.records[0].content.length, 65536);
    assert.equal(large.records[0].truncated, 1);
    assert.equal((await handleAdminConversationRequest(new Request("https://test/api/admin/agent-conversations/999", { headers: { "x-user-id": "8", "x-user-role": "ADMIN" } }), service)).status, 404);
  } finally { db.close(); }
});

test("diagnostic text removes credential-bearing URLs and headers", () => {
  const value = redactDiagnostic({ content: "Bearer abcdef https://oss.test/a?OSSAccessKeyId=secret&Signature=hidden&name=article", args: '{"headers":{"Cookie":"session=x"},"accessToken":"token-value"}' });
  const text = JSON.stringify(value);
  for (const secret of ["abcdef", "=secret", "=hidden", "session=x", "token-value"]) assert.equal(text.includes(secret), false);
  assert.ok(text.includes("name=article"));
});

test("admin diagnostics surface both persisted tool invocations and legacy event-only tool calls without duplication", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite.exec(`
      INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(285,1,'WeChat AI article','ready',12);
      INSERT INTO agent_event(id,conversation_id,run_version,event_type,created_at,data_content) VALUES
        (10,285,6,'tool_start','2026-12-07T07:55:04.000Z','{"tool":"image_generate","invocationId":"img-1","startedAt":"2026-12-07T07:55:04.000Z","request":{"title":"封面","prompt":"minimal"}}'),
        (11,285,6,'tool_result','2026-12-07T07:55:54.000Z','{"tool":"image_generate","invocationId":"img-1","result":{"ok":true,"assetId":229,"url":"https://oss.test/a.png?Signature=SECRET_SIG"}}'),
        (12,285,9,'tool_start','2026-12-07T08:45:01.000Z','{"tool":"image_generate","invocationId":"img-err","startedAt":"2026-12-07T08:45:01.000Z","request":{"prompt":"svg"}}'),
        (13,285,9,'tool_error','2026-12-07T08:46:33.000Z','{"tool":"image_generate","invocationId":"img-err","error":"图片生成模型调用失败"}'),
        (14,285,11,'tool_result','2026-12-07T09:54:22.000Z','{"tool":"create_blog_draft","result":{"ok":true,"draft":{"id":133}}}'),
        (15,285,12,'tool_start','2026-12-07T09:58:55.000Z','{"tool":"image_generate","invocationId":"journaled-1","request":{"prompt":"cover"}}'),
        (16,285,12,'tool_result','2026-12-07T09:59:41.000Z','{"tool":"image_generate","invocationId":"journaled-1","result":{"ok":true,"assetId":233}}');
      INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,result_json,status,started_at,completed_at,created_at)
        VALUES(285,12,'journaled-1','image_generate','{"prompt":"cover"}','{"ok":true,"assetId":233}','SUCCEEDED','2026-12-07T09:58:55.000Z','2026-12-07T09:59:41.000Z','2026-12-07T09:58:55.000Z');
    `);
    const service = new AdminConversationService(new D1AdminConversationMapper(db.binding));
    const page1 = await service.inspect(285, { section: "invocations", afterId: 0, untilId: null, limit: 2 });
    assert.equal(page1.counts.invocations, 4);
    assert.equal(page1.upperIds.invocations, 4);
    assert.equal(page1.records.length, 2);
    assert.equal(page1.records[0].invocationId, "img-1");
    assert.equal(page1.records[0].toolName, "image_generate");
    assert.equal(page1.records[0].status, "SUCCEEDED");
    assert.equal(JSON.parse(page1.records[0].arguments_json).title, "封面");
    assert.equal(page1.records[0].result_json.includes("SECRET_SIG"), false);
    assert.equal(page1.records[1].invocationId, "img-err");
    assert.equal(page1.records[1].status, "FAILED");
    assert.equal(page1.records[1].error_message, "图片生成模型调用失败");

    const page2 = await service.inspect(285, { section: "invocations", afterId: page1.nextAfterId, untilId: page1.upperIds.invocations, limit: 10 });
    assert.equal(page2.records.length, 2);
    assert.equal(page2.records[0].toolName, "create_blog_draft");
    assert.equal(page2.records[0].status, "SUCCEEDED");
    assert.equal(page2.records[1].invocationId, "journaled-1");
    assert.equal(page2.nextAfterId, null);
  } finally {
    db.close();
  }
});
