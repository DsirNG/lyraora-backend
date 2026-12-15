import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  HistoryExcerpt,
  HistoryFilter,
  Project,
  ProjectRepository,
  ProjectFile,
  ProjectScope,
  Revision,
} from "../interfaces/project-repository.js";

const bound = `SELECT p.id FROM agent_project p JOIN agent_project_binding b ON b.project_id=p.id
  JOIN agent_conversation c ON c.id=b.conversation_id AND c.user_id=p.user_id WHERE p.user_id=? AND c.id=?`;
const active = `SELECT id FROM agent_conversation WHERE user_id=? AND id=? AND run_version=? AND cancel_requested=0`;
const fields = `id AS revisionId,EXISTS(SELECT 1 FROM agent_project_binding src WHERE src.conversation_id=source_conversation
  AND src.project_id=r.project_id) AS sourceBound,path,version,state,created_at AS createdAt,source_conversation AS conversationId,source_turn AS turn`;
const scopeArgs = (s: ProjectScope) => [s.userId, s.conversationId, s.runVersion];

export class D1ProjectMapper implements ProjectRepository {
  constructor(private readonly db: D1Binding) {}

  current(s: ProjectScope) {
    return this.db
      .prepare(`SELECT id,name FROM agent_project WHERE id=(${bound})`)
      .bind(s.userId, s.conversationId)
      .first<Project>();
  }

  async list(userId: number, query: string, offset: number) {
    return (
      await this.db
        .prepare(
          `SELECT id,name FROM agent_project WHERE user_id=? AND instr(lower(name),lower(?))>0
      ORDER BY id DESC LIMIT 20 OFFSET ?`,
        )
        .bind(userId, query, offset)
        .all<Project>()
    ).results;
  }

  async bind(s: ProjectScope, name: string, create: boolean) {
    const statements = [];
    if (create)
      statements.push(
        this.db
          .prepare(
            `INSERT INTO agent_project(user_id,name)
      SELECT ?,? WHERE EXISTS(${active}) AND NOT EXISTS(SELECT 1 FROM agent_project_binding WHERE conversation_id=?)
      ON CONFLICT(user_id,name) DO NOTHING`,
          )
          .bind(s.userId, name, ...scopeArgs(s), s.conversationId),
      );
    statements.push(
      this.db
        .prepare(
          `INSERT INTO agent_project_binding(conversation_id,project_id)
      SELECT ?,id FROM agent_project WHERE user_id=? AND name=? AND EXISTS(${active})
      ON CONFLICT(conversation_id) DO NOTHING`,
        )
        .bind(s.conversationId, s.userId, name, ...scopeArgs(s)),
    );
    await this.db.batch(statements);
    return this.db
      .prepare(`SELECT id,name FROM agent_project WHERE id=(${bound}) AND name=? AND EXISTS(${active})`)
      .bind(s.userId, s.conversationId, name, ...scopeArgs(s))
      .first<Project>();
  }

  async galleries(s: ProjectScope) {
    return (await this.db.prepare(`WITH snapshots AS (
      SELECT c.id conversationId,m.id messageId,substr(json_extract(m.content,'$.title'),1,100) title,
        json_array_length(m.content,'$.items') itemCount,
        row_number() OVER(PARTITION BY c.id,json_extract(m.content,'$.id') ORDER BY m.id DESC) revisionRank
      FROM agent_project_binding b JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id
      WHERE b.project_id=(${bound}) AND c.user_id=? AND c.id<>? AND m.role='assistant' AND m.kind='artifact'
        AND CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.kind')='gallery' ELSE 0 END
    ) SELECT conversationId,messageId,title,itemCount FROM snapshots WHERE revisionRank=1 ORDER BY messageId DESC LIMIT 4`)
      .bind(s.userId,s.conversationId,s.userId,s.conversationId).all<Record<string, unknown>>()).results;
  }

  // Sample distinct roles and points in time instead of letting the newest replies crowd out the source.
  async evidence(s: ProjectScope, work: string) {
    return (await this.db.prepare(`WITH eligible AS MATERIALIZED (
      SELECT c.id conversationId,c.title,m.id messageId,m.role,length(m.content) length,
        CASE WHEN ?<>'' AND instr(lower(m.content),lower(?))>0 THEN 1 ELSE 0 END relevant,
        CASE WHEN m.role='user' AND (m.content LIKE '%改为%' OR m.content LIKE '%确认%' OR m.content LIKE '%不要%'
          OR m.content LIKE '%定稿%' OR m.content LIKE '%已发布%' OR m.content LIKE '%instead%') THEN 1 ELSE 0 END correction
      FROM agent_project_binding b JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id
      WHERE b.project_id=(${bound}) AND c.user_id=? AND c.id<>? AND m.kind IN ('message','answer')
        AND m.role IN ('user','assistant') AND length(m.content)>0
    ), picks AS (
      SELECT * FROM (SELECT *,1 priority FROM eligible ORDER BY relevant DESC,length DESC,messageId LIMIT 2)
      UNION ALL SELECT * FROM (SELECT *,2 FROM eligible WHERE role='user' ORDER BY correction DESC,messageId DESC LIMIT 2)
      UNION ALL SELECT * FROM (SELECT *,3 FROM eligible ORDER BY relevant DESC,messageId LIMIT 1)
    ) SELECT conversationId,title,messageId,picks.role,length,0 start,substr(m.content,1,320) excerpt
      FROM picks JOIN agent_message m ON m.id=messageId GROUP BY messageId ORDER BY min(priority),messageId`)
      .bind(work,work,s.userId,s.conversationId,s.userId,s.conversationId).all<HistoryExcerpt>()).results;
  }

  async files(s: ProjectScope, query: string, offset: number, messageId = 0, attachmentId = 0) {
    const msgFilter = messageId > 0 ? "AND m.id=?" : "";
    const msgArgs = messageId > 0 ? [messageId] : [];
    const branchArgs = [s.userId, s.conversationId, s.userId, s.conversationId, ...msgArgs];
    return (await this.db.prepare(`WITH project_target AS (
      SELECT (${bound}) AS id
    ), raw AS MATERIALIZED (
      SELECT c.id AS conversationId, c.user_id AS userId, m.id AS messageId, m.role,
        CAST(json_extract(j.value, '$.id') AS INTEGER) AS attId
      FROM project_target pt JOIN agent_project_binding b ON b.project_id=pt.id
      JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id
      JOIN json_each(CASE WHEN json_valid(m.attachments_json) THEN m.attachments_json ELSE '[]' END) j
      WHERE c.user_id=? AND c.id<>? ${msgFilter}
        AND m.role='user' AND m.kind='message' AND m.attachments_json IS NOT NULL AND m.attachments_json<>'[]'
        AND j.type='object'
      UNION ALL
      SELECT c.id AS conversationId, c.user_id AS userId, m.id AS messageId, m.role,
        CAST(json_extract(j.value, '$.attachmentId') AS INTEGER) AS attId
      FROM project_target pt JOIN agent_project_binding b ON b.project_id=pt.id
      JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id
      JOIN json_each(CASE WHEN json_valid(m.content) AND json_type(m.content,'$.files')='array'
        THEN json_extract(m.content,'$.files') ELSE '[]' END) j
      WHERE c.user_id=? AND c.id<>? ${msgFilter}
        AND m.role='assistant' AND m.kind='artifact'
        AND j.type='object'
    )
    SELECT raw.conversationId, raw.messageId, raw.role, a.id AS attachmentId, a.name
    FROM raw JOIN agent_attachment a ON a.id=raw.attId AND +a.user_id=raw.userId
    WHERE raw.attId>0 AND (?=0 OR a.id=?)
      AND a.content_type NOT LIKE 'image/%' AND instr(lower(a.name),lower(?))>0
    ORDER BY raw.messageId DESC, a.id LIMIT 12 OFFSET ?`)
      .bind(...branchArgs, s.userId, s.conversationId, ...msgArgs, attachmentId, attachmentId, query, offset)
      .all<ProjectFile>()).results;
  }

  async media(s: ProjectScope, query: string, position: number, offset: number, messageId = 0, attachmentId = 0) {
    // Newer gallery snapshots replace older pages, including deleted or missing pages.
    if (messageId > 0) {
      const single = await this.db.prepare(`WITH target AS MATERIALIZED (
        SELECT c.id AS conversationId, c.title AS sourceTitle, m.id AS messageId, m.created_at AS createdAt, m.kind, m.content, m.attachments_json
        FROM agent_message m
        JOIN agent_conversation c ON c.id=m.conversation_id
        JOIN agent_project_binding b ON b.conversation_id=c.id
        WHERE m.id=? AND c.user_id=? AND c.id<>? AND b.project_id=(${bound})
          AND ((m.role='assistant' AND m.kind='artifact' AND json_valid(m.content))
            OR (m.role='user' AND m.attachments_json IS NOT NULL))
      ), media AS (
        SELECT conversationId, sourceTitle, messageId, json_extract(content,'$.title') AS title,
          json_extract(content,'$.id') AS galleryId, json_extract(j.value,'$.position') AS position,
          json_extract(j.value,'$.assetId') AS assetId, json_extract(j.value,'$.attachmentId') AS attachmentId
        FROM target JOIN json_each(target.content,'$.items') j
        WHERE kind='artifact' AND json_extract(content,'$.kind')='gallery' AND j.type='object'
          AND NOT EXISTS (
            SELECT 1 FROM agent_message newer
            WHERE newer.conversation_id=target.conversationId AND newer.created_at>=target.createdAt AND newer.id>target.messageId
              AND newer.role='assistant' AND newer.kind='artifact' AND json_valid(newer.content)
              AND json_extract(newer.content,'$.kind')='gallery'
              AND json_extract(newer.content,'$.id')=json_extract(target.content,'$.id')
          )
        UNION ALL
        SELECT conversationId, sourceTitle, messageId, a.name, NULL, NULL, a.media_asset_id, a.id
        FROM target JOIN json_each(CASE WHEN json_valid(attachments_json) THEN attachments_json ELSE '[]' END) j
        JOIN agent_attachment a ON a.id=CAST(json_extract(j.value,'$.id') AS INTEGER) AND +a.user_id=?
        WHERE target.kind='message' AND a.content_type LIKE 'image/%'
      ) SELECT * FROM media WHERE (assetId IS NOT NULL OR attachmentId IS NOT NULL)
        AND instr(lower(coalesce(title,'')||' '||sourceTitle),lower(?))>0 AND (?=0 OR position=?)
        AND (?=0 OR attachmentId=?)
        ORDER BY messageId DESC,position,attachmentId LIMIT 12 OFFSET ?`)
        .bind(messageId,s.userId,s.conversationId,s.userId,s.conversationId,s.userId,query,position,position,attachmentId,attachmentId,offset)
        .all<Record<string, unknown>>();
      return single.results;
    }
    const rows = await this.db.prepare(`WITH project_target AS (
      SELECT (${bound}) AS id
    ), snapshots AS (
      SELECT c.id AS conversationId, c.title AS sourceTitle, m.id AS messageId, m.content,
        row_number() OVER(PARTITION BY c.id, json_extract(m.content,'$.id') ORDER BY m.id DESC) AS revisionRank
      FROM project_target pt JOIN agent_project_binding b ON b.project_id=pt.id
      JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id
      WHERE c.user_id=? AND c.id<>?
        AND m.role='assistant' AND m.kind='artifact'
        AND CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.kind')='gallery' ELSE 0 END
    ), uploads AS (
      SELECT c.id AS conversationId, c.title AS sourceTitle, m.id AS messageId, m.attachments_json
      FROM project_target pt JOIN agent_project_binding b ON b.project_id=pt.id
      JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id
      WHERE c.user_id=? AND c.id<>?
        AND m.role='user' AND m.attachments_json IS NOT NULL AND m.attachments_json<>'[]'
    ), media AS (
      SELECT conversationId,sourceTitle,messageId,json_extract(content,'$.title') AS title,
        json_extract(content,'$.id') AS galleryId,json_extract(j.value,'$.position') AS position,
        json_extract(j.value,'$.assetId') AS assetId,json_extract(j.value,'$.attachmentId') AS attachmentId
      FROM snapshots JOIN json_each(snapshots.content,'$.items') j WHERE revisionRank=1 AND j.type='object'
      UNION ALL
      SELECT conversationId,sourceTitle,messageId,a.name,NULL,NULL,a.media_asset_id,a.id
      FROM uploads JOIN json_each(CASE WHEN json_valid(attachments_json) THEN attachments_json ELSE '[]' END) j
      JOIN agent_attachment a ON a.id=CAST(json_extract(j.value,'$.id') AS INTEGER) AND +a.user_id=?
      WHERE a.content_type LIKE 'image/%'
    ) SELECT * FROM media WHERE (assetId IS NOT NULL OR attachmentId IS NOT NULL)
      AND instr(lower(coalesce(title,'')||' '||sourceTitle),lower(?))>0 AND (?=0 OR position=?)
      AND (?=0 OR attachmentId=?)
      ORDER BY messageId DESC,position,attachmentId LIMIT 12 OFFSET ?`)
      .bind(s.userId,s.conversationId,s.userId,s.conversationId,s.userId,s.conversationId,s.userId,query,position,position,attachmentId,attachmentId,offset)
      .all<Record<string, unknown>>();
    return rows.results;
  }

  async history(s: ProjectScope, f: HistoryFilter) {
    // Resolve both ends on every read. Removing a binding immediately revokes future lookups.
    // Limit each sibling's indexed tail before sorting across conversations. Full-text scans
    // are kept out of this always-on recent-history path.
    if (!f.query && !f.messageId && !f.beforeId && !f.conversationId) {
      return (
        await this.db
          .prepare(
            `SELECT c.id AS conversationId,c.title,m.id AS messageId,m.role,0 AS start,
          length(m.content) AS length,substr(m.content,1,800) AS excerpt
        FROM agent_project_binding b JOIN agent_conversation c ON c.id=b.conversation_id
        JOIN agent_message m ON m.id IN (SELECT id FROM agent_message WHERE conversation_id=b.conversation_id
          AND kind IN ('message','answer') AND role IN ('user','assistant') AND length(content)>0 ORDER BY id DESC LIMIT 6)
        WHERE b.project_id=(${bound}) AND c.user_id=? AND c.id<>? ORDER BY m.id DESC LIMIT 6`,
          )
          .bind(s.userId, s.conversationId, s.userId, s.conversationId)
          .all<HistoryExcerpt>()
      ).results;
    }
    const query = f.query ?? "";
    const start = f.messageId ? "?" : "max(0,instr(lower(m.content),lower(?))-161)";
    const clauses = [
      "b.project_id=(" + bound + ")",
      "c.user_id=?",
      "c.id<>?",
      "m.kind IN ('message','answer')",
      "m.role IN ('user','assistant')",
      "length(m.content)>0",
    ];
    const args: (string | number)[] = [
      f.messageId ? (f.offset ?? 0) : query,
      s.userId,
      s.conversationId,
      s.userId,
      s.conversationId,
    ];
    if (f.conversationId) {
      clauses.push("c.id=?");
      args.push(f.conversationId);
    }
    if (f.messageId) {
      clauses.push("m.id=?");
      args.push(f.messageId);
    }
    if (f.beforeId) {
      clauses.push("m.id<?");
      args.push(f.beforeId);
    }
    if (query) {
      clauses.push("instr(lower(m.content),lower(?))>0");
      args.push(query);
    }
    return (
      await this.db
        .prepare(
          `WITH hits AS (
      SELECT c.id AS conversationId,c.title,m.id AS messageId,m.role,${start} AS start,m.content
      FROM agent_project_binding b JOIN agent_conversation c ON c.id=b.conversation_id
      JOIN agent_message m ON m.conversation_id=c.id WHERE ${clauses.join(" AND ")}
      ORDER BY m.id DESC LIMIT 6)
      SELECT conversationId,title,messageId,role,start,length(content) AS length,substr(content,start+1,800) AS excerpt
      FROM hits ORDER BY messageId DESC`,
        )
        .bind(...args)
        .all<HistoryExcerpt>()
    ).results;
  }

  async search(s: ProjectScope, query: string, offset: number, historyPath?: string) {
    const filter = historyPath
      ? `path=?`
      : `NOT EXISTS(SELECT 1 FROM agent_project_revision n
      WHERE n.project_id=r.project_id AND n.path=r.path AND n.version>r.version)
      AND (instr(lower(path),lower(?))>0 OR instr(lower(content),lower(?))>0)`;
    return (
      await this.db
        .prepare(
          `SELECT ${fields},substr(content,1,150) AS content FROM agent_project_revision r
      WHERE project_id=(${bound}) AND ${filter} ORDER BY ${historyPath ? "version DESC" : "(state='locked') DESC,(state='confirmed') DESC,id DESC"}
      LIMIT 12 OFFSET ?`,
        )
        .bind(s.userId, s.conversationId, ...(historyPath ? [historyPath] : [query, query]), offset)
        .all<Revision>()
    ).results;
  }

  read(s: ProjectScope, path: string, version?: number) {
    return this.db
      .prepare(
        `SELECT ${fields},content FROM agent_project_revision r WHERE project_id=(${bound})
      AND path=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1`,
      )
      .bind(s.userId, s.conversationId, path, version ?? null, version ?? null)
      .first<Revision>();
  }

  async append(s: ProjectScope, project: string, r: Revision, key: string) {
    // Compare and append in one statement. Confirmation copies a specific immutable revision.
    const result = await this.db
      .prepare(
        `INSERT INTO agent_project_revision
      (project_id,path,version,state,content,source_conversation,source_turn,request_key)
      SELECT p.id,?,?,?,?,?,?,? FROM agent_project p WHERE p.id=(${bound}) AND p.name=? AND EXISTS(${active})
      AND ?=1+coalesce((SELECT max(version) FROM agent_project_revision WHERE project_id=p.id AND path=?),0)
      AND ((?=1 AND ?='proposal') OR EXISTS(SELECT 1 FROM agent_project_revision prev
        WHERE prev.project_id=p.id AND prev.path=? AND prev.version=? AND prev.state!='locked'
        AND ((?='proposal' AND prev.state='proposal') OR (?!='proposal' AND prev.content=?))))
      ON CONFLICT DO NOTHING`,
      )
      .bind(
        r.path,
        r.version,
        r.state,
        r.content,
        s.conversationId,
        s.runVersion,
        key,
        s.userId,
        s.conversationId,
        project,
        ...scopeArgs(s),
        r.version,
        r.path,
        r.version,
        r.state,
        r.path,
        r.version - 1,
        r.state,
        r.state,
        r.content,
      )
      .run();
    if (result.meta.changes) return true;
    return !!(await this.db
      .prepare(
        `SELECT 1 FROM agent_project_revision WHERE project_id=(${bound}) AND path=? AND version=?
      AND state=? AND content=? AND source_conversation=? AND source_turn=? AND request_key=?`,
      )
      .bind(s.userId, s.conversationId, r.path, r.version, r.state, r.content, s.conversationId, s.runVersion, key)
      .first());
  }
}
