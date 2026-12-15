import type { D1Binding } from "@dinqor/worker-runtime";
import type { AgentMemoryRepository, AgentMemoryRow, AgentMemoryWrite } from "../interfaces/agent-memory-repository.js";

const COLUMNS = `
  id, user_id AS userId, memory_key AS memoryKey, kind, content, tags,
  source_conversation_id AS sourceConversationId, hit_count AS hitCount,
  last_used_at AS lastUsedAt, created_at AS createdAt, updated_at AS updatedAt
`;

export class D1AgentMemoryMapper implements AgentMemoryRepository {
  constructor(private readonly db: D1Binding) {}

  async upsert(input: AgentMemoryWrite): Promise<AgentMemoryRow | null> {
    const tags = (input.tags ?? "").trim().slice(0, 300);
    if (input.sourceRunVersion !== undefined) return this.learn(input, tags);
    await this.db.batch([
      // Explicit corrections supersede automatic inference, even after the global entry is forgotten.
      this.db.prepare(`DELETE FROM agent_context_memory WHERE user_id=? AND (memory_key=? OR lower(content)=lower(?))`)
        .bind(input.userId, input.memoryKey, input.content),
      this.db.prepare(`
        DELETE FROM agent_memory
        WHERE user_id = ? AND NOT EXISTS (
          SELECT 1 FROM agent_memory WHERE user_id = ? AND memory_key = ?
        ) AND id IN (
          SELECT id FROM agent_memory WHERE user_id = ?
          ORDER BY CASE WHEN kind IN ('LESSON', 'PREFERENCE', 'PROFILE') THEN 1 ELSE 0 END ASC,
            hit_count ASC, updated_at ASC, id ASC
          LIMIT max((SELECT COUNT(*) FROM agent_memory WHERE user_id = ?) - 199, 0)
        )
      `).bind(input.userId, input.userId, input.memoryKey, input.userId, input.userId),
      this.db.prepare(`
        INSERT INTO agent_memory (
          user_id, memory_key, kind, content, tags, source_conversation_id
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, memory_key) DO UPDATE SET
          kind = excluded.kind,
          content = excluded.content,
          tags = CASE WHEN excluded.tags = '' THEN agent_memory.tags ELSE excluded.tags END,
          source_conversation_id = excluded.source_conversation_id,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE agent_memory.content <> excluded.content OR agent_memory.kind <> excluded.kind
          OR (excluded.tags <> '' AND agent_memory.tags <> excluded.tags)
      `).bind(input.userId, input.memoryKey, input.kind, input.content, tags, input.sourceConversationId),
    ]);
    return this.db.prepare(`
      SELECT ${COLUMNS} FROM agent_memory WHERE user_id = ? AND memory_key = ? LIMIT 1
    `).bind(input.userId, input.memoryKey).first<AgentMemoryRow>();
  }

  private async learn(input: AgentMemoryWrite, tags: string): Promise<AgentMemoryRow | null> {
    const { userId, sourceConversationId: conversation, sourceRunVersion: version, memoryKey, kind } = input;
    if (!conversation || !version) return null;
    const content = input.content.replace(/\s+/gu, " ");
    // One transactional check-and-write: a late background run, duplicate or manual conflict is a no-op.
    const results = await this.db.batch([
      this.db.prepare(`INSERT INTO agent_context_memory(user_id, conversation_id, message_id, memory_key, kind, content, tags)
        SELECT c.user_id,c.id,m.id,?,?,?,? FROM agent_conversation c JOIN agent_message m ON c.id=m.conversation_id
        WHERE c.user_id=? AND c.id=? AND m.run_version=? AND m.role='user' AND m.kind='message'
          AND NOT EXISTS (SELECT 1 FROM agent_memory WHERE user_id=c.user_id AND (memory_key=? OR lower(content)=lower(?)))
          AND NOT EXISTS (SELECT 1 FROM agent_context_memory WHERE user_id=c.user_id AND conversation_id=c.id
            AND memory_key<>? AND lower(content)=lower(?))
        ON CONFLICT(user_id, conversation_id, memory_key) DO UPDATE SET
          kind=excluded.kind, content=excluded.content, tags=excluded.tags, message_id=excluded.message_id,
          updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE excluded.message_id > agent_context_memory.message_id
        RETURNING -id AS id, user_id AS userId, memory_key AS memoryKey, kind, content, tags,
          conversation_id AS sourceConversationId, hit_count AS hitCount, last_used_at AS lastUsedAt,
          created_at AS createdAt, updated_at AS updatedAt`)
        .bind(memoryKey, kind, content, tags, userId, conversation, version, memoryKey, content, memoryKey, content),
      this.db.prepare(`DELETE FROM agent_context_memory WHERE id IN (SELECT id FROM agent_context_memory
        WHERE user_id=? AND conversation_id=? ORDER BY message_id DESC, id DESC LIMIT -1 OFFSET 40)`)
        .bind(userId, conversation),
    ]);
    return (results[0].results?.[0] as unknown as AgentMemoryRow | undefined) ?? null;
  }

  async delete(userId: number, memoryKey: string, conversationId?: number): Promise<boolean> {
    const global = this.db.prepare(`DELETE FROM agent_memory WHERE user_id = ? AND memory_key = ?`).bind(userId, memoryKey);
    if (!conversationId) return (await global.run()).meta.changes > 0;
    const local = this.db.prepare(`DELETE FROM agent_context_memory WHERE user_id=? AND conversation_id=? AND memory_key=?`)
      .bind(userId, conversationId, memoryKey);
    return (await this.db.batch([global, local])).some(result => result.meta.changes > 0);
  }

  async list(userId: number, limit: number, conversationId?: number): Promise<AgentMemoryRow[]> {
    if (conversationId) {
      const result = await this.db.prepare(`SELECT ${COLUMNS} FROM agent_memory WHERE user_id=?
        UNION ALL SELECT -id AS id, user_id, memory_key, kind, content, tags, conversation_id,
          hit_count, last_used_at, created_at, updated_at FROM agent_context_memory WHERE user_id=? AND conversation_id=?
        ORDER BY updatedAt DESC, id DESC LIMIT ?`).bind(userId, userId, conversationId, limit).all<AgentMemoryRow>();
      return result.results;
    }
    const result = await this.db.prepare(`
      SELECT ${COLUMNS} FROM agent_memory
      WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?
    `).bind(userId, limit).all<AgentMemoryRow>();
    return result.results;
  }

  async markRecalled(userId: number, ids: number[], usedAt: string): Promise<void> {
    // Local rows use negative IDs inside the ranking engine only (no collision with global row IDs).
    const local = ids.filter(id => id < 0).map(id => -id);
    if (local.length) {
      await this.db.prepare(`UPDATE agent_context_memory SET hit_count=hit_count+1,last_used_at=?
        WHERE user_id=? AND id IN (${local.map(() => "?").join(",")})`).bind(usedAt, userId, ...local).run();
      ids = ids.filter(id => id > 0);
    }
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(", ");
    await this.db.prepare(`
      UPDATE agent_memory SET hit_count = hit_count + 1, last_used_at = ?
      WHERE user_id = ? AND id IN (${placeholders})
    `).bind(usedAt, userId, ...ids).run();
  }
}
