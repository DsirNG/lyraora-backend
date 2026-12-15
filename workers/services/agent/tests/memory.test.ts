/** Long-term memory service (agent-memory-service.ts) with an in-memory, user-scoped repository. */
import test from "node:test";
import assert from "node:assert/strict";
import { AgentMemoryService, AgentMemoryError } from "../src/services/agent-memory-service.js";

class FakeRepo {
  rows: any[] = [];
  private id = 1;
  private clock = 0;
  async upsert(input: any) {
    const now = new Date(Date.UTC(2026, 0, 1, 0, 0, this.clock++)).toISOString();
    let row = this.rows.find((r) => r.userId === input.userId && r.memoryKey === input.memoryKey);
    if (row) Object.assign(row, { kind: input.kind, content: input.content, tags: input.tags ?? row.tags, updatedAt: now });
    else {
      row = { id: this.id++, userId: input.userId, memoryKey: input.memoryKey, kind: input.kind, content: input.content,
        tags: input.tags ?? "", sourceConversationId: input.sourceConversationId, hitCount: 0, lastUsedAt: null, createdAt: now, updatedAt: now };
      this.rows.push(row);
    }
    return { ...row };
  }
  async delete(userId: number, key: string) { const n = this.rows.length; this.rows = this.rows.filter((r) => !(r.userId === userId && r.memoryKey === key)); return this.rows.length < n; }
  async list(userId: number, limit: number) { return this.rows.filter((r) => r.userId === userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit).map((r) => ({ ...r })); }
  async markRecalled(userId: number, ids: number[]) { for (const r of this.rows) if (r.userId === userId && ids.includes(r.id)) r.hitCount++; }
}
const make = () => { const repo = new FakeRepo(); return { repo, svc: new AgentMemoryService(repo as any) }; };

test("memories are isolated per user (recall and delete)", async () => {
  const { svc } = make();
  await svc.remember(1, "writing-style", "PREFERENCE", "喜欢简洁的写作风格", 1, "写作 风格");
  assert.equal((await svc.recall(2, "写作风格")).length, 0);
  assert.equal(await svc.forget(2, "writing-style"), false);
  assert.equal((await svc.recall(1, "写作风格")).length, 1);
});

test("same key updates in place instead of creating a duplicate", async () => {
  const { svc, repo } = make();
  await svc.remember(1, "Writing Style", "PREFERENCE", "简洁", 1);
  await svc.remember(1, "writing-style", "PREFERENCE", "详细", 1);
  assert.equal(repo.rows.length, 1);
  assert.equal(repo.rows[0].content, "详细");
});

test("validation: empty key/content, oversize content, unknown kind falls back to FACT", async () => {
  const { svc } = make();
  await assert.rejects(() => svc.remember(1, "", "FACT", "x", 1), AgentMemoryError);
  await assert.rejects(() => svc.remember(1, "k", "FACT", "  ", 1), AgentMemoryError);
  await assert.rejects(() => svc.remember(1, "k", "FACT", "x".repeat(2001), 1), AgentMemoryError);
  assert.equal((await svc.remember(1, "k", "WHATEVER", "x", 1)).kind, "FACT");
});

test("Chinese bigram matching finds a relevant FACT memory", async () => {
  const { svc } = make();
  await svc.remember(1, "deploy-region", "FACT", "生产环境部署在新加坡区域", 1, "部署 区域");
  await svc.remember(1, "pet", "FACT", "养了一只猫", 1);
  const hits = await svc.recall(1, "我们的部署区域是哪里");
  assert.deepEqual(hits.map((h) => h.memoryKey), ["deploy-region"]);
});

test("resident kinds (LESSON/PREFERENCE/PROFILE) are always injected into context", async () => {
  const { svc } = make();
  await svc.remember(1, "no-emoji", "LESSON", "回答里不要使用表情符号", 1);
  const ctx = await svc.context(1, "今天股市怎么样");
  assert.ok(ctx.includes("no-emoji"));
});

test("remember tool: delete action and unknown action", async () => {
  const { svc } = make();
  await svc.remember(1, "tmp", "FACT", "x", 1);
  const del = await svc.executeRemember(1, 1, { action: "delete", memoryKey: "tmp" });
  assert.equal((del.data as any).removed, true);
  await assert.rejects(() => svc.executeRemember(1, 1, { action: "explode", memoryKey: "tmp" }), AgentMemoryError);
});

test("remember() refuses secrets and sensitive IDs, matching the self-learning path", async () => {
  const { svc } = make();
  await assert.rejects(() => svc.remember(1, "my-key", "FACT", "我的 api_key = sk-abcdefghijklmnopqrstuvwxyz", 1), AgentMemoryError);
  await assert.rejects(() => svc.remember(1, "pw", "FACT", "password: hunter2hunter2", 1), AgentMemoryError);
  await assert.rejects(() => svc.remember(1, "gh", "FACT", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", 1), AgentMemoryError);
  await assert.rejects(() => svc.remember(1, "idcard", "FACT", "身份证 110101199003071234", 1), AgentMemoryError);
});

test("a content-free follow-up ('继续') still surfaces the most recent PROJECT memory", async () => {
  const { svc } = make();
  await svc.remember(1, "blog-refactor", "PROJECT", "正在重构博客后台 workers 服务", 1, "博客 重构");
  const ctx = await svc.context(1, "继续");
  assert.ok(ctx.includes("blog-refactor"));
});
