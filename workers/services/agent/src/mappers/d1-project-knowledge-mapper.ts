import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  ProjectDocumentMutationOutcome,
  ProjectKnowledgeDocDetail,
  ProjectKnowledgeDocSummary,
  ProjectKnowledgeDocVersion,
  ProjectKnowledgeFile,
  ProjectKnowledgeGallery,
  ProjectKnowledgeRepository,
  ProjectKnowledgeSummary,
} from "../interfaces/project-knowledge-repository.js";

export class D1ProjectKnowledgeMapper implements ProjectKnowledgeRepository {
  constructor(private readonly db: D1Binding) {}

  findOwnedProject(userId: number, projectId: number): Promise<ProjectKnowledgeSummary | null> {
    return this.db
      .prepare(`SELECT id, name FROM agent_project WHERE id = ? AND user_id = ?`)
      .bind(projectId, userId)
      .first<ProjectKnowledgeSummary>();
  }

  async listLatestDocuments(projectId: number): Promise<ProjectKnowledgeDocSummary[]> {
    return (
      await this.db
        .prepare(
          `SELECT r.path, r.version, r.state, substr(r.content, 1, 160) AS excerpt,
            r.created_at AS updatedAt, r.source_conversation AS sourceConversation, r.source_turn AS sourceTurn
          FROM agent_project_revision r
          WHERE r.project_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM agent_project_revision n
              WHERE n.project_id = r.project_id AND n.path = r.path AND n.version > r.version
            )
          ORDER BY r.path ASC
          LIMIT 300`,
        )
        .bind(projectId)
        .all<ProjectKnowledgeDocSummary>()
    ).results;
  }

  async listProjectFiles(userId: number, projectId: number): Promise<ProjectKnowledgeFile[]> {
    return (
      await this.db
        .prepare(
          `WITH raw AS MATERIALIZED (
            SELECT c.id AS conversationId, coalesce(c.title, '') AS conversationTitle, c.user_id AS userId,
              m.id AS messageId, m.role,
              CAST(json_extract(j.value, '$.id') AS INTEGER) AS attId
            FROM agent_project_binding b
            JOIN agent_conversation c ON c.id = b.conversation_id
            JOIN agent_message m ON m.conversation_id = c.id
            JOIN json_each(CASE WHEN json_valid(m.attachments_json) THEN m.attachments_json ELSE '[]' END) j
            WHERE b.project_id = ? AND c.user_id = ?
              AND m.role = 'user' AND m.kind = 'message'
              AND m.attachments_json IS NOT NULL AND m.attachments_json <> '[]'
              AND j.type = 'object'
            UNION ALL
            SELECT c.id AS conversationId, coalesce(c.title, '') AS conversationTitle, c.user_id AS userId,
              m.id AS messageId, m.role,
              CAST(json_extract(j.value, '$.attachmentId') AS INTEGER) AS attId
            FROM agent_project_binding b
            JOIN agent_conversation c ON c.id = b.conversation_id
            JOIN agent_message m ON m.conversation_id = c.id
            JOIN json_each(CASE WHEN json_valid(m.content) AND json_type(m.content, '$.files') = 'array'
              THEN json_extract(m.content, '$.files') ELSE '[]' END) j
            WHERE b.project_id = ? AND c.user_id = ?
              AND m.role = 'assistant' AND m.kind = 'artifact'
              AND j.type = 'object'
          )
          SELECT raw.conversationId, raw.conversationTitle, raw.messageId, raw.role,
            a.id AS attachmentId, a.name, a.content_type AS contentType, a.size_bytes AS sizeBytes, a.created_at AS createdAt
          FROM raw
          JOIN agent_attachment a ON a.id = raw.attId AND +a.user_id = raw.userId
          WHERE raw.attId > 0 AND a.content_type NOT LIKE 'image/%'
          ORDER BY raw.messageId DESC, a.id DESC
          LIMIT 40`,
        )
        .bind(projectId, userId, projectId, userId)
        .all<ProjectKnowledgeFile>()
    ).results;
  }

  async listProjectGalleries(userId: number, projectId: number): Promise<ProjectKnowledgeGallery[]> {
    return (
      await this.db
        .prepare(
          `WITH snapshots AS (
            SELECT c.id AS conversationId, coalesce(c.title, '') AS conversationTitle, m.id AS messageId,
              coalesce(CAST(json_extract(m.content, '$.id') AS TEXT), '') AS galleryId,
              coalesce(substr(json_extract(m.content, '$.title'), 1, 100), '') AS title,
              coalesce(json_array_length(m.content, '$.items'), 0) AS itemCount,
              row_number() OVER (PARTITION BY c.id, json_extract(m.content, '$.id') ORDER BY m.id DESC) AS revisionRank
            FROM agent_project_binding b
            JOIN agent_conversation c ON c.id = b.conversation_id
            JOIN agent_message m ON m.conversation_id = c.id
            WHERE b.project_id = ? AND c.user_id = ? AND m.role = 'assistant' AND m.kind = 'artifact'
              AND CASE WHEN json_valid(m.content) THEN json_extract(m.content, '$.kind') = 'gallery' ELSE 0 END
          )
          SELECT conversationId, conversationTitle, messageId, galleryId, title, itemCount
          FROM snapshots WHERE revisionRank = 1
          ORDER BY messageId DESC
          LIMIT 20`,
        )
        .bind(projectId, userId)
        .all<ProjectKnowledgeGallery>()
    ).results;
  }

  readDocument(projectId: number, path: string, version?: number): Promise<ProjectKnowledgeDocDetail | null> {
    return this.db
      .prepare(
        `SELECT path, version, state, content, created_at AS createdAt,
          source_conversation AS sourceConversation, source_turn AS sourceTurn
        FROM agent_project_revision
        WHERE project_id = ? AND path = ? AND (? IS NULL OR version = ?)
        ORDER BY version DESC
        LIMIT 1`,
      )
      .bind(projectId, path, version ?? null, version ?? null)
      .first<ProjectKnowledgeDocDetail>();
  }

  async listDocumentVersions(projectId: number, path: string): Promise<ProjectKnowledgeDocVersion[]> {
    return (
      await this.db
        .prepare(
          `SELECT version, state, created_at AS createdAt,
            source_conversation AS sourceConversation, source_turn AS sourceTurn
          FROM agent_project_revision
          WHERE project_id = ? AND path = ?
          ORDER BY version DESC
          LIMIT 50`,
        )
        .bind(projectId, path)
        .all<ProjectKnowledgeDocVersion>()
    ).results;
  }

  private async resolveBoundConversationId(userId: number, projectId: number, conversationId: number): Promise<number> {
    if (!conversationId) return 0;
    const row = await this.db
      .prepare(
        `SELECT c.id FROM agent_conversation c
        JOIN agent_project_binding b ON b.conversation_id = c.id
        WHERE c.id = ? AND c.user_id = ? AND b.project_id = ?`,
      )
      .bind(conversationId, userId, projectId)
      .first<{ id: number }>();
    return row ? row.id : 0;
  }

  async saveDocumentRevision(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    content: string;
    state: "proposal" | "confirmed" | "locked";
    conversationId: number;
    requestId: string;
  }): Promise<ProjectDocumentMutationOutcome> {
    const project = await this.findOwnedProject(input.userId, input.projectId);
    if (!project) return { status: "not_found" };
    const sourceConversation = await this.resolveBoundConversationId(input.userId, input.projectId, input.conversationId);

    const existingIdempotent = await this.db
      .prepare(
        `SELECT path, version, state, content, created_at AS createdAt,
          source_conversation AS sourceConversation, source_turn AS sourceTurn
        FROM agent_project_revision
        WHERE project_id = ? AND source_conversation = ? AND source_turn = 0 AND request_key = ?
          AND path = ? AND content = ?`,
      )
      .bind(input.projectId, sourceConversation, input.requestId, input.path, input.content)
      .first<ProjectKnowledgeDocDetail>();
    if (existingIdempotent) return { status: "ok", revision: existingIdempotent };

    const nextVersion = input.expectedVersion + 1;
    const inserted = await this.db
      .prepare(
        `INSERT INTO agent_project_revision
          (project_id, path, version, state, content, source_conversation, source_turn, request_key)
        SELECT p.id, ?, ?, ?, ?, ?, 0, ?
        FROM agent_project p
        WHERE p.id = ? AND p.user_id = ?
          AND ? = 1 + coalesce((SELECT max(version) FROM agent_project_revision WHERE project_id = p.id AND path = ?), 0)
          AND (? = 1 OR EXISTS (
            SELECT 1 FROM agent_project_revision prev
            WHERE prev.project_id = p.id AND prev.path = ? AND prev.version = ? AND prev.state != 'locked'
          ))
        ON CONFLICT DO NOTHING`,
      )
      .bind(
        input.path,
        nextVersion,
        input.state,
        input.content,
        sourceConversation,
        input.requestId,
        input.projectId,
        input.userId,
        nextVersion,
        input.path,
        nextVersion,
        input.path,
        input.expectedVersion,
      )
      .run();

    if (inserted.meta.changes) {
      const revision = await this.readDocument(input.projectId, input.path, nextVersion);
      if (revision) return { status: "ok", revision };
    }

    const latest = await this.readDocument(input.projectId, input.path);
    if (latest && latest.version === input.expectedVersion && latest.state === "locked") {
      return { status: "locked" };
    }
    return { status: "version_conflict" };
  }

  async reviewDocumentRevision(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    state: "proposal" | "confirmed" | "locked";
    conversationId: number;
    requestId: string;
  }): Promise<ProjectDocumentMutationOutcome> {
    const project = await this.findOwnedProject(input.userId, input.projectId);
    if (!project) return { status: "not_found" };
    const sourceConversation = await this.resolveBoundConversationId(input.userId, input.projectId, input.conversationId);

    const existingIdempotent = await this.db
      .prepare(
        `SELECT path, version, state, content, created_at AS createdAt,
          source_conversation AS sourceConversation, source_turn AS sourceTurn
        FROM agent_project_revision
        WHERE project_id = ? AND source_conversation = ? AND source_turn = 0 AND request_key = ?
          AND path = ? AND state = ?`,
      )
      .bind(input.projectId, sourceConversation, input.requestId, input.path, input.state)
      .first<ProjectKnowledgeDocDetail>();
    if (existingIdempotent) return { status: "ok", revision: existingIdempotent };

    const latest = await this.readDocument(input.projectId, input.path);
    if (!latest) return { status: "not_found" };
    if (latest.version !== input.expectedVersion) return { status: "version_conflict" };
    if (latest.state === input.state) return { status: "ok", revision: latest };

    const nextVersion = input.expectedVersion + 1;
    const inserted = await this.db
      .prepare(
        `INSERT INTO agent_project_revision
          (project_id, path, version, state, content, source_conversation, source_turn, request_key)
        SELECT p.id, ?, ?, ?, prev.content, ?, 0, ?
        FROM agent_project p
        JOIN agent_project_revision prev ON prev.project_id = p.id AND prev.path = ? AND prev.version = ?
        WHERE p.id = ? AND p.user_id = ?
          AND ? = 1 + coalesce((SELECT max(version) FROM agent_project_revision WHERE project_id = p.id AND path = ?), 0)
        ON CONFLICT DO NOTHING`,
      )
      .bind(
        input.path,
        nextVersion,
        input.state,
        sourceConversation,
        input.requestId,
        input.path,
        input.expectedVersion,
        input.projectId,
        input.userId,
        nextVersion,
        input.path,
      )
      .run();

    if (inserted.meta.changes) {
      const revision = await this.readDocument(input.projectId, input.path, nextVersion);
      if (revision) return { status: "ok", revision };
    }
    return { status: "version_conflict" };
  }
}
