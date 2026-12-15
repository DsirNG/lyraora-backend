import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1ProjectKnowledgeMapper } from "../.test-build/mappers/d1-project-knowledge-mapper.js";
import { D1ProjectMapper } from "../.test-build/mappers/d1-project-mapper.js";
import { D1AgentAttachmentMapper } from "../.test-build/mappers/d1-agent-attachment-mapper.js";
import { AgentProjectService } from "../.test-build/services/agent-project-service.js";
import {
  extractReferencedAssetMentions,
  ProjectKnowledgeService,
} from "../.test-build/services/project-knowledge-service.js";
import { handleAgentProjectKnowledgeRequest } from "../.test-build/controllers/agent-project-knowledge-controller.js";
import { AgentToolExecutionPipeline } from "../.test-build/services/agent-tool-runtime.js";

test("extractReferencedAssetMentions parses character asset tables, ranges, inline mentions, and ignores attachment columns", () => {
  const markdown = [
    "### 人物资产索引",
    "",
    "| 编号 | 人物 | 素材ID | 附件编号 |",
    "|---|---|---:|---:|",
    "| P01-A | 现年舅舅 | 491 | 191 |",
    "| P01-B | 年轻舅舅 | 495 | 192 |",
    "| P03-A | 真小川 | 493—494 | 193 |",
    "",
    "补充参考：assetId=499，以及 素材480，附件198 不应计入。",
  ].join("\n");

  const mentions = extractReferencedAssetMentions(markdown);
  assert.deepEqual(mentions, [
    { assetId: 491, label: "P01-A · 现年舅舅" },
    { assetId: 495, label: "P01-B · 年轻舅舅" },
    { assetId: 493, label: "P03-A · 真小川" },
    { assetId: 494, label: "P03-A · 真小川" },
    { assetId: 499, label: "" },
    { assetId: 480, label: "" },
  ]);
});

test("project knowledge controller supports tree overview, asset resolution, version history, confirm/lock/unlock, and LLM write protection", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());

  db.sqlite.exec(`
    INSERT INTO agent_project(id, user_id, name) VALUES (10, 42, '吊脚楼'), (11, 99, '他人项目');
    INSERT INTO agent_conversation(id, user_id, title, run_version) VALUES (321, 42, '吊脚饭制作', 1), (322, 99, '他人会话', 1);
    INSERT INTO agent_project_binding(conversation_id, project_id) VALUES (321, 10), (322, 11);
    INSERT INTO agent_attachment(id, user_id, object_key, name, content_type, size_bytes)
      VALUES (191, 42, 'u42/script.docx', '吊脚饭_完整母稿_V1.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 40960);
    INSERT INTO agent_message(id, conversation_id, run_version, role, kind, content, attachments_json)
      VALUES
        (2718, 321, 1, 'user', 'message', '母稿在这', '[{"id":191}]'),
        (2802, 321, 1, 'assistant', 'artifact', '{"kind":"gallery","id":"gal-e01","title":"第一集《攥着的牙》","items":[{"position":1,"assetId":360},{"position":2,"assetId":361}]}', NULL);
    INSERT INTO agent_project_revision(project_id, path, version, state, content, source_conversation, source_turn, request_key)
      VALUES
        (10, '吊脚饭/01-剧情与伏笔核对', 1, 'proposal', '第一版伏笔梳理', 321, 1, 'init-1'),
        (10, '吊脚饭/04-人物资产图与引用规范', 1, 'proposal', '| 编号 | 人物 | 素材ID |\n|---|---|---:|\n| P01-A | 现年舅舅 | 491 |\n| P01-B | 他人素材 | 999 |', 321, 2, 'init-4');
  `);

  const ownedMedia = new Map([
    [
      "42:491",
      {
        id: 491,
        url: "https://cdn.example/signed/491.png",
        publicUrl: "https://api.example/public/491.png",
        contentType: "image/png",
        width: 1086,
        height: 1448,
        originalName: "P01-A 现年舅舅",
      },
    ],
  ]);

  const knowledgeService = new ProjectKnowledgeService(new D1ProjectKnowledgeMapper(db.binding), {
    async findOwned(userId, id) {
      return ownedMedia.get(`${userId}:${id}`) ?? null;
    },
  });

  const callApi = async (method, urlPath, body, userId = 42) => {
    const req = new Request(`https://api.example${urlPath}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = await handleAgentProjectKnowledgeRequest(req, knowledgeService, async () => userId);
    assert.ok(res, `expected controller response for ${method} ${urlPath}`);
    return { status: res.status, json: await res.json() };
  };

  // 1. Cross-user isolation
  const forbidden = await callApi("GET", "/api/agent/projects/10/knowledge", null, 99);
  assert.equal(forbidden.status, 404);

  // 2. Knowledge overview returns latest docs, bound files (.docx), and galleries
  const overview = await callApi("GET", "/api/agent/projects/10/knowledge");
  assert.equal(overview.status, 200);
  assert.equal(overview.json.data.project.name, "吊脚楼");
  assert.equal(overview.json.data.documents.length, 2);
  assert.equal(overview.json.data.files.length, 1);
  assert.equal(overview.json.data.files[0].attachmentId, 191);
  assert.equal(overview.json.data.galleries.length, 1);
  assert.equal(overview.json.data.galleries[0].itemCount, 2);

  // 3. Document detail resolves owned asset 491 and excludes unowned asset 999
  const detail = await callApi(
    "GET",
    `/api/agent/projects/10/documents?path=${encodeURIComponent("吊脚饭/04-人物资产图与引用规范")}`,
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.document.version, 1);
  assert.equal(detail.json.data.referencedAssets.length, 1);
  assert.deepEqual(detail.json.data.referencedAssets[0], {
    assetId: 491,
    label: "P01-A · 现年舅舅",
    title: "P01-A 现年舅舅",
    url: "https://api.example/public/491.png",
    contentType: "image/png",
    width: 1086,
    height: 1448,
  });

  // 4. One-click Confirm (v1 -> v2 confirmed) and Lock (v2 -> v3 locked)
  const confirmed = await callApi("POST", "/api/agent/projects/10/documents/review", {
    path: "吊脚饭/04-人物资产图与引用规范",
    expectedVersion: 1,
    state: "confirmed",
    conversationId: 321,
    requestId: "req_confirm_0001",
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.data.revision.version, 2);
  assert.equal(confirmed.json.data.revision.state, "confirmed");

  const locked = await callApi("POST", "/api/agent/projects/10/documents/review", {
    path: "吊脚饭/04-人物资产图与引用规范",
    expectedVersion: 2,
    state: "locked",
    conversationId: 321,
    requestId: "req_lock_000001",
  });
  assert.equal(locked.status, 200);
  assert.equal(locked.json.data.revision.version, 3);
  assert.equal(locked.json.data.revision.state, "locked");

  // 5. While locked, both UI edit and LLM write_project_document are blocked!
  const blockedUiEdit = await callApi("PUT", "/api/agent/projects/10/documents", {
    path: "吊脚饭/04-人物资产图与引用规范",
    expectedVersion: 3,
    content: "试图改写已锁定设定",
    requestId: "req_edit_blocked",
  });
  assert.equal(blockedUiEdit.status, 409);

  const agentProject = new AgentProjectService(new D1ProjectMapper(db.binding));
  const scope = { userId: 42, conversationId: 321, runVersion: 1 };
  const { tools } = await agentProject.turn(scope, "修改人物资产规范");
  const pipeline = new AgentToolExecutionPipeline(tools);
  const llmAttempt = await pipeline.execute(
    {
      name: "write_project_document",
      arguments: {
        project: "吊脚楼",
        path: "吊脚饭/04-人物资产图与引用规范",
        expectedVersion: 3,
        content: "AI试图覆盖已锁定设定",
      },
    },
    { ...scope, invocationId: "inv-1", idempotencyKey: "inv-1", signal: new AbortController().signal },
  );
  assert.equal(llmAttempt.data.ok, false);

  // 6. Unlock (v3 -> v4 confirmed), edit in UI (v4 -> v5 proposal), create new doc (v1 proposal)
  const unlocked = await callApi("POST", "/api/agent/projects/10/documents/review", {
    path: "吊脚饭/04-人物资产图与引用规范",
    expectedVersion: 3,
    state: "confirmed",
    requestId: "req_unlock_0001",
  });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.json.data.revision.version, 4);
  assert.equal(unlocked.json.data.revision.state, "confirmed");

  const edited = await callApi("PUT", "/api/agent/projects/10/documents", {
    path: "吊脚饭/04-人物资产图与引用规范",
    expectedVersion: 4,
    content: "| 编号 | 人物 | 素材ID |\n|---|---|---:|\n| P01-A | 现年舅舅（修订） | 491 |",
    requestId: "req_edit_000001",
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.data.revision.version, 5);
  assert.equal(edited.json.data.revision.state, "proposal");

  const createdNew = await callApi("PUT", "/api/agent/projects/10/documents", {
    path: "吊脚饭/05-场景资产与空间平面规范",
    expectedVersion: 0,
    content: "## 老宅平面方位\n- 西屋窗户在左侧灰墙",
    requestId: "req_create_0001",
  });
  assert.equal(createdNew.status, 200);
  assert.equal(createdNew.json.data.revision.version, 1);

  const historyView = await callApi(
    "GET",
    `/api/agent/projects/10/documents?path=${encodeURIComponent("吊脚饭/04-人物资产图与引用规范")}&version=1`,
  );
  assert.equal(historyView.status, 200);
  assert.equal(historyView.json.data.document.version, 1);
  assert.equal(historyView.json.data.versions.length, 5);
});

test("project file, targeted media, and attachment queries use agent_attachment PRIMARY KEY instead of nested user_id scans", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());

  db.sqlite.exec(`
    INSERT INTO agent_project(id, user_id, name) VALUES (10, 42, '吊脚楼');
    INSERT INTO agent_conversation(id, user_id, title, run_version) VALUES (300, 42, '历史会话', 1), (321, 42, '当前会话', 1);
    INSERT INTO agent_project_binding(conversation_id, project_id) VALUES (300, 10), (321, 10);
  `);
  const insertAtt = db.sqlite.prepare(
    `INSERT INTO agent_attachment(id, user_id, object_key, name, content_type, size_bytes) VALUES (?, 42, ?, ?, ?, 1024)`,
  );
  for (let i = 1; i <= 200; i++) {
    insertAtt.run(i, `k/${i}`, i === 191 ? "母稿V1.docx" : `img_${i}.png`, i === 191 ? "application/msword" : "image/png");
  }
  const insertMsg = db.sqlite.prepare(
    `INSERT INTO agent_message(id, conversation_id, run_version, role, kind, content, attachments_json) VALUES (?, 300, 1, ?, ?, ?, ?)`,
  );
  for (let i = 1; i <= 300; i++) {
    insertMsg.run(i, i % 2 ? "user" : "assistant", i % 2 ? "message" : "answer", `msg-${i}`, i === 51 ? '[{"id":191}]' : null);
  }
  // Superseded gallery at 301 and latest gallery at 302
  insertMsg.run(
    301,
    "assistant",
    "artifact",
    JSON.stringify({ kind: "gallery", id: "gal-e01", title: "第一集旧版", items: [{ position: 1, assetId: 100 }] }),
    null,
  );
  insertMsg.run(
    302,
    "assistant",
    "artifact",
    JSON.stringify({ kind: "gallery", id: "gal-e01", title: "第一集新版", items: [{ position: 1, assetId: 360 }] }),
    null,
  );

  const attPlan = db.sqlite
    .prepare(
      `EXPLAIN QUERY PLAN SELECT id FROM agent_attachment WHERE +user_id = 42 AND id IN (SELECT CAST(value AS INTEGER) FROM json_each('[191,192]'))`,
    )
    .all()
    .map((r) => r.detail)
    .join(" | ");
  assert.match(attPlan, /INTEGER PRIMARY KEY/);
  assert.doesNotMatch(attPlan, /idx_agent_attachment_user_created/);

  const kbMapper = new D1ProjectKnowledgeMapper(db.binding);
  const files = await kbMapper.listProjectFiles(42, 10);
  assert.equal(files.length, 1);
  assert.equal(files[0].attachmentId, 191);

  const projectMapper = new D1ProjectMapper(db.binding);
  const scope = { userId: 42, conversationId: 321, runVersion: 1 };
  // Superseded gallery message 301 must still return empty
  const superseded = await projectMapper.media(scope, "", 1, 0, 301, 0);
  assert.equal(superseded.length, 0);
  // Latest gallery message 302 returns assetId 360 via direct PK lookup on m.id
  const latestPage = await projectMapper.media(scope, "", 1, 0, 302, 0);
  assert.equal(latestPage.length, 1);
  assert.equal(latestPage[0].assetId, 360);

  const attMapper = new D1AgentAttachmentMapper(db.binding);
  const ownedMany = await attMapper.findOwnedMany(42, [191, 192]);
  assert.equal(ownedMany.length, 2);

  // Verify partial indexes idx_agent_message_artifacts and idx_agent_message_user_attachments
  // prevent scanning plain-text chat messages across project file/gallery/media lookups.
  const plans = [];
  const instrumented = {
    ...db.binding,
    prepare(sql) {
      return {
        bind(...args) {
          if (sql.includes("agent_message")) {
            const plan = db.sqlite
              .prepare("EXPLAIN QUERY PLAN " + sql)
              .all(...args)
              .map((r) => r.detail)
              .join("\n");
            plans.push({ sql, plan });
          }
          return db.binding.prepare(sql).bind(...args);
        },
      };
    },
  };
  const kbIndexed = new D1ProjectKnowledgeMapper(instrumented);
  const projIndexed = new D1ProjectMapper(instrumented);
  assert.equal((await kbIndexed.listProjectFiles(42, 10)).length, 1);
  assert.equal((await kbIndexed.listProjectGalleries(42, 10)).length, 1);
  assert.equal((await projIndexed.files(scope, "", 0)).length, 1);
  assert.equal((await projIndexed.galleries(scope)).length, 1);
  assert.equal((await projIndexed.media(scope, "", 0, 0)).length, 1);
  assert.equal(plans.length, 5);
  for (const { sql, plan } of plans) {
    assert.doesNotMatch(
      plan,
      /idx_agent_message_conversation_created|idx_project_history|SCAN m\b/,
      `expected partial asset/artifact index instead of full message scan:\n${plan}\nSQL:\n${sql}`,
    );
    assert.match(plan, /idx_agent_message_artifacts|idx_agent_message_user_attachments/);
  }
});
