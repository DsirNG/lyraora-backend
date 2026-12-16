import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { handleAgentMcpWorkspaceRequest } from "../src/controllers/agent-mcp-workspace-controller.js";
import { D1AgentConversationMapper } from "../src/mappers/d1-agent-conversation-mapper.js";
import { D1ProjectKnowledgeMapper } from "../src/mappers/d1-project-knowledge-mapper.js";
import { AgentConversationService } from "../src/services/agent-conversation-service.js";
import { ProjectKnowledgeService } from "../src/services/project-knowledge-service.js";
import { TestD1 } from "./support/d1.js";

function fullMigrationSchema(): string {
  const dir = new URL("../migrations/", import.meta.url);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(new URL(name, dir), "utf8"))
    .join("\n");
}

async function callWorkspace(
  db: TestD1,
  conversations: AgentConversationService,
  knowledge: ProjectKnowledgeService,
  body: Record<string, unknown>,
  media?: any,
) {
  const response = await handleAgentMcpWorkspaceRequest(
    new Request("https://agent.internal/internal/platform-integration/mcp/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    db as any,
    conversations,
    knowledge,
    media,
  );
  assert.ok(response);
  return { status: response.status, data: await response.json() as any };
}

test("internal MCP workspace controller supports conversations, episode binding, long project knowledge docs, and strict owner isolation", async (t) => {
  const db = new TestD1(fullMigrationSchema());
  t.after(() => db.raw.close());
  const conversations = new AgentConversationService(new D1AgentConversationMapper(db as any));
  const knowledge = new ProjectKnowledgeService(new D1ProjectKnowledgeMapper(db as any));

  // Seed user 1 conversation and user 2 private conversation
  const c1 = await conversations.create(1, "第一集分镜构思");
  assert.ok(c1);
  db.raw.prepare(
    "INSERT INTO agent_message(conversation_id, run_version, role, kind, content) VALUES (?, 1, 'user', 'message', ?), (?, 1, 'assistant', 'answer', ?)",
  ).run(c1.conversation.id, "主角在雨夜登场，手持青铜古剑", c1.conversation.id, "已记录第一集开场镜头设定");

  const c2 = await conversations.create(2, "用户2私密项目对话");
  assert.ok(c2);

  // Create project and bind episode conversation
  const createdProj = await callWorkspace(db, conversations, knowledge, {
    operation: "create_project",
    userId: 1,
    name: "青铜纪元",
  });
  assert.equal(createdProj.status, 200);
  const projectId = createdProj.data.id;
  assert.ok(projectId > 0);

  const bound = await callWorkspace(db, conversations, knowledge, {
    operation: "bind_conversation_project",
    userId: 1,
    conversationId: c1.conversation.id,
    projectId,
  });
  assert.equal(bound.status, 200);
  assert.equal(bound.data.moved, true);

  // List conversations filtered by projectId
  const listConvs = await callWorkspace(db, conversations, knowledge, {
    operation: "list_conversations",
    userId: 1,
    projectId,
  });
  assert.equal(listConvs.status, 200);
  assert.equal(listConvs.data.items.length, 1);
  assert.equal(listConvs.data.items[0].id, c1.conversation.id);

  // Read conversation detail
  const convDetail = await callWorkspace(db, conversations, knowledge, {
    operation: "get_conversation",
    userId: 1,
    conversationId: c1.conversation.id,
  });
  assert.equal(convDetail.status, 200);
  assert.equal(convDetail.data.messages.length, 2);
  assert.match(convDetail.data.messages[0].content, /青铜古剑/);

  // User 1 cannot access User 2's conversation
  const forbiddenConv = await callWorkspace(db, conversations, knowledge, {
    operation: "get_conversation",
    userId: 1,
    conversationId: c2.conversation.id,
  });
  assert.equal(forbiddenConv.status, 404);

  // Save > 8,000 char episode script into project knowledge base
  const longEpisode = `# 第01集：雨夜青铜\n\n${"镜头与台词设定段落。".repeat(1200)}`;
  assert.ok(longEpisode.length > 10_000);
  const savedDoc = await callWorkspace(db, conversations, knowledge, {
    operation: "save_project_document",
    userId: 1,
    projectId,
    path: "episodes/第01集-雨夜青铜.md",
    expectedVersion: 0,
    content: longEpisode,
    state: "proposal",
  });
  assert.equal(savedDoc.status, 200);
  assert.equal(savedDoc.data.revision.version, 1);

  // Review / finalize episode document
  const reviewedDoc = await callWorkspace(db, conversations, knowledge, {
    operation: "review_project_document",
    userId: 1,
    projectId,
    path: "episodes/第01集-雨夜青铜.md",
    expectedVersion: 1,
    state: "confirmed",
  });
  assert.equal(reviewedDoc.status, 200);
  assert.equal(reviewedDoc.data.revision.state, "confirmed");

  // Overview + read document + search project history
  const overview = await callWorkspace(db, conversations, knowledge, {
    operation: "get_project_knowledge",
    userId: 1,
    projectId,
  });
  assert.equal(overview.status, 200);
  assert.equal(overview.data.documents.length, 1);
  assert.equal(overview.data.documents[0].path, "episodes/第01集-雨夜青铜.md");

  const readDoc = await callWorkspace(db, conversations, knowledge, {
    operation: "read_project_document",
    userId: 1,
    projectId,
    path: "episodes/第01集-雨夜青铜.md",
  });
  assert.equal(readDoc.status, 200);
  assert.equal(readDoc.data.document.content.length, longEpisode.length);

  const historyHits = await callWorkspace(db, conversations, knowledge, {
    operation: "search_project_history",
    userId: 1,
    projectId,
    query: "青铜古剑",
  });
  assert.equal(historyHits.status, 200);
  assert.equal(historyHits.data.hits.length, 1);

  // User 2 cannot read User 1's project knowledge
  const forbiddenProj = await callWorkspace(db, conversations, knowledge, {
    operation: "get_project_knowledge",
    userId: 2,
    projectId,
  });
  assert.equal(forbiddenProj.status, 404);
});

test("internal MCP workspace enriches assetId gallery items and supports get_media_asset with inline images and owner isolation", async (t) => {
  const db = new TestD1(fullMigrationSchema());
  t.after(() => db.raw.close());
  const conversations = new AgentConversationService(new D1AgentConversationMapper(db as any));
  const knowledge = new ProjectKnowledgeService(new D1ProjectKnowledgeMapper(db as any));

  const c1 = await conversations.create(1, "人物定妆参考板 V1");
  assert.ok(c1);
  const galleryPayload = JSON.stringify({
    kind: "gallery",
    id: "char-board-v1",
    title: "人物定妆参考板 V1",
    items: [
      { assetId: 491, title: "舅舅现年" },
      { assetId: 492, title: "母亲入殓" },
    ],
  });
  db.raw.prepare(
    "INSERT INTO agent_message(conversation_id, run_version, role, kind, content) VALUES (?, 1, 'assistant', 'artifact', ?)",
  ).run(c1.conversation.id, galleryPayload);

  const sampleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const media = {
    async findOwned(userId: number, id: number) {
      if (userId !== 1 || (id !== 491 && id !== 492)) return null;
      return {
        id,
        url: `https://api-ppt.dsircity.top/v1/local-media/asset-${id}.png?sig=ok`,
        contentType: "image/png",
        width: 1024,
        height: 1536,
        originalName: id === 491 ? "舅舅现年.png" : "母亲入殓.png",
        size: sampleBytes.byteLength,
      };
    },
    async readOwned(userId: number, id: number) {
      if (userId !== 1 || (id !== 491 && id !== 492)) return null;
      return { bytes: sampleBytes, contentType: "image/png" };
    },
  };

  // get_conversation enriches gallery items that only had assetId
  const conv = await callWorkspace(db, conversations, knowledge, {
    operation: "get_conversation",
    userId: 1,
    conversationId: c1.conversation.id,
  }, media);
  assert.equal(conv.status, 200);
  const enrichedGallery = JSON.parse(conv.data.messages[0].content);
  assert.equal(enrichedGallery.items[0].url, "https://api-ppt.dsircity.top/v1/local-media/asset-491.png?sig=ok");
  assert.equal(enrichedGallery.items[1].url, "https://api-ppt.dsircity.top/v1/local-media/asset-492.png?sig=ok");
  assert.equal(enrichedGallery.items[0].width, 1024);

  // Single get_media_asset returns URL + inline base64 image by default
  const single = await callWorkspace(db, conversations, knowledge, {
    operation: "get_media_asset",
    userId: 1,
    assetId: 491,
  }, media);
  assert.equal(single.status, 200);
  assert.equal(single.data.asset.assetId, 491);
  assert.equal(single.data.asset.imageIncluded, true);
  assert.equal(single.data.inlineImages.length, 1);
  assert.equal(single.data.inlineImages[0].mimeType, "image/png");
  assert.equal(single.data.inlineImages[0].dataBase64, Buffer.from(sampleBytes).toString("base64"));

  // Batch get_media_asset returns URLs + missingAssetIds without inline bloat by default
  const batch = await callWorkspace(db, conversations, knowledge, {
    operation: "get_media_asset",
    userId: 1,
    assetIds: [491, 492, 999],
  }, media);
  assert.equal(batch.status, 200);
  assert.equal(batch.data.assets.length, 2);
  assert.deepEqual(batch.data.missingAssetIds, [999]);
  assert.equal(batch.data.inlineImages, undefined);

  // Owner isolation: user 2 cannot read user 1's asset 491
  const forbidden = await callWorkspace(db, conversations, knowledge, {
    operation: "get_media_asset",
    userId: 2,
    assetId: 491,
  }, media);
  assert.equal(forbidden.status, 404);
});
