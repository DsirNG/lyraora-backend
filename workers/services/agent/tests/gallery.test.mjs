import test from "node:test";
import assert from "node:assert/strict";
import {
  galleryPages,
  galleryTools,
} from "../.test-build/services/agent-gallery.js";
import { AgentToolExecutionPipeline } from "../.test-build/services/agent-tool-runtime.js";
import { AgentToolRouter } from "../.test-build/services/agent-tool-router.js";

test("native gallery keeps positions, isolates owners and persists references, never delivery URLs", async () => {
  const snapshots = [],
    events = [];
  const tools = galleryTools(
    {
      get: async (owner, conversation, key) =>
        snapshots.find(
          (g) =>
            g.id === key && g.conversationId === conversation && owner === 5,
        ),
    },
    {
      findOwned: async (owner, id) => {
        assert.equal(owner, 5);
        if (id === 18) throw new Error("unavailable");
        return { url: "https://test.example/signed", contentType: "image/png" };
      },
    },
    { resolveOwned: async () => [{ contentType: "image/png" }] },
    {
      saveSpecialMessage: async (a, b, c, d, g) => snapshots.push(g),
      appendEvent: async () => 3,
    },
    (...e) => events.push(e),
  );
  const pipeline = new AgentToolExecutionPipeline(tools);
  const context = {
    userId: 5,
    conversationId: 312,
    runVersion: 1,
    signal: new AbortController().signal,
  };
  const router = new AgentToolRouter(
    [...tools.values()].map((t) => t.definition()),
    "把第一集汇总成叠加卡片",
  );
  assert.ok(router.visible().some((t) => t.name === "create_gallery"));
  const items = Array.from({ length: 26 }, (_, i) => ({
    position: i + 1,
    assetId: i + 1,
  })).filter((p) => p.position !== 7);
  const { data } = await pipeline.execute(
    {
      name: "create_gallery",
      arguments: { title: "第一集", items, expectedCount: 26 },
    },
    context,
  );
  assert.deepEqual(data.missingPositions, [7, 18]);
  assert.equal(data.resolvedCount, 24);
  assert.equal(data.status, "PARTIAL");
  assert.equal(snapshots[0].items[7].assetId, 8);
  assert.equal(events[0][1], "artifact");
  assert.ok(!JSON.stringify(events).includes("https:"));
  const updated = await pipeline.execute(
    {
      name: "update_gallery",
      arguments: {
        galleryId: data.galleryId,
        items: [
          { position: 7, assetId: 70 },
          { position: 18, attachmentId: 75 },
        ],
      },
    },
    context,
  );
  assert.equal(updated.data.status, "COMPLETED");
  assert.equal(snapshots[1].items.length, 26);
  assert.equal(snapshots[0].items[6].missing, true);
  assert.equal(
    (
      await pipeline.execute(
        { name: "get_gallery", arguments: { galleryId: data.galleryId } },
        { ...context, userId: 6 },
      )
    ).ok,
    false,
  );
});
test("gallery rejects ambiguous positions and multiple sources", () => {
  assert.throws(() =>
    galleryPages({
      items: [
        { position: 1, assetId: 3 },
        { position: 1, assetId: 4 },
      ],
    }),
  );
  assert.throws(() =>
    galleryPages({ items: [{ position: 1, assetId: 3, attachmentId: 4 }] }),
  );
  assert.throws(() => galleryPages({ expectedCount: 2, assetIds: [4, 2, 7] }));
  assert.deepEqual(
    galleryPages({ assetIds: [4, 2, 7] }).map((x) => x.assetId),
    [4, 2, 7],
  );
});
