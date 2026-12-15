import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  AgentAutoSkillCreate,
  AgentSkillCreate,
  AgentSkillRecord,
  AgentSkillRepository,
} from "../interfaces/agent-skill-repository.js";

const SKILL_COLUMNS = `
  id, user_id AS userId, skill_key AS skillKey, version, name, description,
  instructions, tool_names_json AS toolNamesJson, status,
  created_at AS createdAt, updated_at AS updatedAt`;

const AUTO_SKILL_COLUMNS = `
  id, user_id AS userId, skill_key AS skillKey, version, name, description,
  instructions, tool_names_json AS toolNamesJson, source,
  source_conversation_id AS sourceConversationId, status,
  created_at AS createdAt, updated_at AS updatedAt`;

/** Stores each user Skill revision as an immutable, owner-scoped D1 row. */
export class D1AgentSkillMapper implements AgentSkillRepository {
  constructor(private readonly db: D1Binding) {}

  async listActive(userId: number): Promise<AgentSkillRecord[]> {
    const rows = await this.db.prepare(`
      SELECT ${AUTO_SKILL_COLUMNS} FROM agent_skill
      WHERE user_id = ? AND status = 'ACTIVE'
      ORDER BY CASE WHEN source = 'AUTO' THEN 1 ELSE 0 END ASC, updated_at DESC, skill_key ASC, version DESC
    `).bind(userId).all<AgentSkillRecord>();
    return rows.results;
  }

  createVersion(userId: number, skill: AgentSkillCreate): Promise<AgentSkillRecord | null> {
    // Compute the next version in the same statement as INSERT so concurrent creates
    // cannot allocate the same version for this user's skill key.
    return this.db.prepare(`
      INSERT INTO agent_skill (
        user_id, skill_key, version, name, description, instructions,
        tool_names_json, status, created_at, updated_at
      )
      SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, 'ACTIVE',
             strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM agent_skill WHERE user_id = ? AND skill_key = ?
      RETURNING ${SKILL_COLUMNS}
    `).bind(
      userId,
      skill.skillKey,
      skill.name,
      skill.description,
      skill.instructions,
      skill.toolNamesJson,
      userId,
      skill.skillKey,
    ).first<AgentSkillRecord>();
  }

  async upsertAutoVersion(
    userId: number,
    skill: AgentAutoSkillCreate,
    maxAutoSkills = 20,
  ): Promise<AgentSkillRecord | null> {
    const manualConflict = await this.db.prepare(`
      SELECT id FROM agent_skill
      WHERE user_id = ? AND skill_key = ? AND source != 'AUTO' AND status = 'ACTIVE'
      LIMIT 1
    `).bind(userId, skill.skillKey).first<{ id: number }>();

    let targetKey = skill.skillKey;
    if (manualConflict) {
      targetKey = (skill.skillKey.startsWith("auto-")
        ? `${skill.skillKey}-learned`
        : `auto-${skill.skillKey}`).slice(0, 79).replace(/-+$/g, "");
      const secondaryConflict = await this.db.prepare(`
        SELECT id FROM agent_skill
        WHERE user_id = ? AND skill_key = ? AND source != 'AUTO' AND status = 'ACTIVE'
        LIMIT 1
      `).bind(userId, targetKey).first<{ id: number }>();
      if (secondaryConflict) return null;
    }

    await this.db.batch([
      // Only archive previous AUTO versions of the target key; manual skills are never archived by self-learning.
      this.db.prepare(`
        UPDATE agent_skill
        SET status = 'ARCHIVED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE user_id = ? AND skill_key = ? AND source = 'AUTO' AND status = 'ACTIVE'
      `).bind(userId, targetKey),
      // Evict oldest auto-learned skills when the user exceeds the auto-skill cap.
      this.db.prepare(`
        UPDATE agent_skill
        SET status = 'ARCHIVED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE user_id = ? AND source = 'AUTO' AND status = 'ACTIVE'
          AND id IN (
            SELECT id FROM agent_skill
            WHERE user_id = ? AND source = 'AUTO' AND status = 'ACTIVE'
            ORDER BY updated_at ASC, id ASC
            LIMIT max((SELECT COUNT(*) FROM agent_skill WHERE user_id = ? AND source = 'AUTO' AND status = 'ACTIVE') - ?, 0)
          )
      `).bind(userId, userId, userId, Math.max(1, maxAutoSkills - 1)),
      this.db.prepare(`
        INSERT INTO agent_skill (
          user_id, skill_key, version, name, description, instructions,
          tool_names_json, source, source_conversation_id, status, created_at, updated_at
        )
        SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?, 'AUTO', ?, 'ACTIVE',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM agent_skill
        WHERE user_id = ? AND skill_key = ?
          AND NOT EXISTS (
            SELECT 1 FROM agent_skill
            WHERE user_id = ? AND skill_key = ? AND source != 'AUTO' AND status = 'ACTIVE'
          )
      `).bind(
        userId,
        targetKey,
        skill.name,
        skill.description,
        skill.instructions,
        skill.toolNamesJson,
        skill.sourceConversationId,
        userId,
        targetKey,
        userId,
        targetKey,
      ),
    ]);
    return this.db.prepare(`
      SELECT ${AUTO_SKILL_COLUMNS} FROM agent_skill
      WHERE user_id = ? AND skill_key = ? AND source = 'AUTO' AND status = 'ACTIVE'
      ORDER BY version DESC LIMIT 1
    `).bind(userId, targetKey).first<AgentSkillRecord>();
  }

  async archive(userId: number, skillId: number): Promise<boolean> {
    const row = await this.db.prepare(`
      UPDATE agent_skill
      SET status = 'ARCHIVED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND user_id = ? AND status = 'ACTIVE'
      RETURNING id
    `).bind(skillId, userId).first<{ id: number }>();
    return row !== null;
  }
}
