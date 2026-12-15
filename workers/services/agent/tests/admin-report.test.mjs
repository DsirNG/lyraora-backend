import assert from "node:assert/strict";
import test from "node:test";
import { adminReportQuery } from "@dinqor/worker-runtime";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1AdminReportMapper } from "../.test-build/mappers/d1-admin-report-mapper.js";
import { AdminReportCache, AdminReportService } from "../.test-build/services/admin-report-service.js";
import { handleAdminReportRequest } from "../.test-build/controllers/admin-report-controller.js";
test("operational metadata is paginated and filtered without disclosing private content", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite
      .exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(1,2,'private title'),(2,3,'private other');
 INSERT INTO agent_message(conversation_id,role,kind,content) VALUES(1,'user','message','PRIVATE PROMPT'),(2,'user','message','OTHER PRIVATE');
 INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status) VALUES(1,1,'one','search_web','{"query":"PRIVATE"}','SUCCEEDED'),(2,1,'two','other_tool','{}','FAILED')`);
    const mapper = new D1AdminReportMapper(db.binding),
      q = adminReportQuery(new URL("https://test?days=30"));
    const all = await mapper.report(q);
    assert.equal(all.summary.activeUsers, 2);
    assert.equal(all.total, 2);
    assert.equal((await mapper.report({ ...q, scope: "search" })).total, 1);
    const filtered = await mapper.report({
      ...q,
      userId: 2,
      size: 1,
      offset: 0,
    });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.records.length, 1);
    assert.equal(filtered.records[0].userId, 2);
    assert.equal(JSON.stringify(all).includes("PRIVATE"), false);
    const service = new AdminReportService(mapper),
      req = () => new Request("https://test/api/admin/operations/agent");
    assert.equal((await handleAdminReportRequest(req(), service)).status, 401);
    assert.equal(
      (
        await handleAdminReportRequest(
          new Request(req(), {
            headers: { "x-user-id": "2", "x-user-role": "USER" },
          }),
          service,
        )
      ).status,
      403,
    );
    const response = await handleAdminReportRequest(
      new Request(req(), {
        headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
      }),
      service,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
  } finally {
    db.close();
  }
});

test("generationTasks reconciles crashed image_edit runs via tool invocation journal and backfills request arguments", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const nowIso = new Date().toISOString();
    db.sqlite.exec(`
      INSERT INTO agent_conversation(id, user_id, title, status, run_version, error_message)
      VALUES (306, 1, 'story', 'ready', 34, NULL);
    `);
    const insertEvent = db.sqlite.prepare(`
      INSERT INTO agent_event(id, conversation_id, run_version, event_type, data_content, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertInv = db.sqlite.prepare(`
      INSERT INTO agent_tool_invocation(conversation_id, run_version, invocation_id, tool_name, arguments_json, result_json, status, error_message, started_at, completed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1) Historical interrupted image_edit (no request in tool_start, no tool_error/tool_result event, settled FAILED in journal)
    insertEvent.run(
      32910, 306, 22, "tool_start",
      JSON.stringify({ tool: "image_edit", invocationId: "inv-32910", phase: "start", startedAt: nowIso, outputType: "image" }),
      nowIso,
    );
    insertEvent.run(32938, 306, 22, "error", JSON.stringify("任务被中断（连接断开或服务异常），请重试。"), nowIso);
    insertInv.run(
      306, 22, "inv-32910", "image_edit",
      JSON.stringify({ asset_id: 320, image_source: "asset_id", prompt: "旧井场景无字参考资产" }),
      null, "FAILED", "任务被中断（连接断开或服务异常），请重试。",
      "2026-12-11T12:46:18.064Z", "2026-12-11T12:56:19.220Z", nowIso,
    );

    // 2) Historical succeeded image_edit without request in tool_start -> backfilled from invocation arguments_json
    insertEvent.run(
      33221, 306, 25, "tool_start",
      JSON.stringify({ tool: "image_edit", invocationId: "inv-33221", phase: "start", startedAt: nowIso, outputType: "image" }),
      nowIso,
    );
    insertEvent.run(
      33243, 306, 25, "tool_result",
      JSON.stringify({
        tool: "image_edit",
        invocationId: "inv-33221",
        result: {
          ok: true,
          assetId: 334,
          url: "https://cdn.example/334.png",
          upstreamRequest: { model: "gpt-image-2.5-flare", sourceAssetId: 324 },
          upstreamResponse: { status: "success", model: "gpt-image-2.5-flare", size: "1086x1448" },
        },
      }),
      nowIso,
    );
    insertInv.run(
      306, 25, "inv-33221", "image_edit",
      JSON.stringify({ asset_id: 324, image_source: "asset_id", prompt: "第二集第5页" }),
      null, "SUCCEEDED", null,
      "2026-12-11T14:01:43.832Z", "2026-12-11T14:02:30.816Z", nowIso,
    );

    const mapper = new D1AdminReportMapper(db.binding);
    const q = adminReportQuery(new URL("https://test?days=30"));
    const report = await mapper.generationTasks(q);
    assert.equal(report.total, 2);

    const succeeded = report.records.find((r) => r.id === 33221);
    assert.equal(succeeded.status, "SUCCEEDED");
    assert.deepEqual(succeeded.request, { asset_id: 324, image_source: "asset_id", prompt: "第二集第5页" });
    assert.equal(succeeded.durationMs, 46984);

    const crashed = report.records.find((r) => r.id === 32910);
    assert.equal(crashed.status, "FAILED");
    assert.equal(crashed.errorMessage, "任务被中断（连接断开或服务异常），请重试。");
    assert.deepEqual(crashed.request, { asset_id: 320, image_source: "asset_id", prompt: "旧井场景无字参考资产" });
    assert.equal(crashed.outcome.error, "任务被中断（连接断开或服务异常），请重试。");
  } finally {
    db.close();
  }
});

test('search report combines legacy events with journal once and keeps totals beyond last page', async t => {
  const db=testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  db.sqlite.exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(1,2,'a'),(2,3,'b');
    INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
      VALUES(1,1,'a','search_web','{}','SUCCEEDED');
    INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES
      (1,1,'tool_start','{"tool":"search_web","invocationId":"a"}'),
      (1,1,'tool_start','{"tool":"search_images","invocationId":"b"}'),
      (1,1,'tool_error','{"invocationId":"b"}'),
      (2,1,'tool_start','{"tool":"search_web","invocationId":"c"}'),
      (2,1,'tool_start','{"tool":"image_edit","invocationId":"d"}')`);
  const mapper=new D1AdminReportMapper(db.binding);
  const q={...adminReportQuery(new URL('https://test?days=30')),scope:'search',userId:2,size:1,offset:0};
  const page=await mapper.report(q);
  assert.equal(page.total,2);
  assert.equal(page.records.length,1);
  assert.deepEqual(Object.keys(page.records[0]).sort(),['completedAt','createdAt','id','kind','status','userId']);
  assert.equal(page.breakdown.find(x=>x.feature==='search_images').failed,1);
  assert.equal(page.breakdown.find(x=>x.feature==='search_web').succeeded,1);
  const empty=await mapper.report({...q,offset:12});
  assert.equal(empty.total,2);
  assert.deepEqual(empty.records,[]);
  assert.equal((await mapper.generationTasks(q)).total,0);
  const end=await mapper.generationTasks({...q,userId:null,offset:12});
  assert.equal(end.total,1);
  assert.deepEqual(end.records,[]);
  db.sqlite.exec('DROP INDEX idx_event_report_starts; DROP INDEX idx_event_workspace_results; DROP INDEX idx_event_stage_lookup; DROP INDEX idx_event_report_outcomes;');
  assert.equal((await mapper.report(q)).total,2);
  assert.equal((await mapper.generationTasks({...q,userId:null})).total,1);
});

test('tool total includes groups outside top 40 on an empty page', async t => {
  const db = testD1(new URL('../migrations/', import.meta.url));
  t.after(() => db.close());
  db.sqlite.exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(1,2,'demo');
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<45)
    INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
      SELECT 1,1,'call-'||i,'tool-'||i,'{}','SUCCEEDED' FROM seq`);
  const mapper = new D1AdminReportMapper(db.binding);
  const q = { ...adminReportQuery(new URL('https://test?days=30')), offset: 50 };
  const report = await mapper.report(q);
  assert.equal(report.total, 45);
  assert.equal(report.breakdown.length, 40);
  assert.equal('matchedTotal' in report.breakdown[0], false);
  assert.deepEqual(report.records, []);
  assert.equal((await mapper.report({ ...q, userId: 3 })).total, 0);
});

test("AdminReportService caches identical queries within TTL, isolates distinct filters, and expires cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let reportCalls = 0, genCalls = 0;
  const repo = {
    async report(q) {
      reportCalls++;
      return { total: reportCalls, scope: q.scope, userId: q.userId };
    },
    async generationTasks(q) {
      genCalls++;
      return { total: genCalls, records: [], offset: q.offset };
    },
  };
  const cache = new AdminReportCache(60_000);
  const service = new AdminReportService(repo, cache);
  const q1 = adminReportQuery(new URL("https://test?days=30"));

  // Repeated calls within 60s coalesce to 1 repository execution
  const [a, b] = await Promise.all([service.report(q1), service.report({ ...q1 })]);
  assert.equal(a.total, 1);
  assert.equal(b.total, 1);
  assert.equal(reportCalls, 1);

  // Distinct filter (scope / userId) does not collide
  const searchRes = await service.report({ ...q1, scope: "search" });
  assert.equal(searchRes.scope, "search");
  assert.equal(reportCalls, 2);

  // Generation view cached independently
  await service.generationTasks(q1);
  await service.generationTasks(q1);
  assert.equal(genCalls, 1);

  // Advance past 60s TTL -> reloads from repository
  t.mock.timers.tick(61_000);
  const refreshed = await service.report(q1);
  assert.equal(refreshed.total, 3);
  assert.equal(reportCalls, 3);
});
