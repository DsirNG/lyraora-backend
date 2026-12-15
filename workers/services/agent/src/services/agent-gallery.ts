import { toolEventsSql } from "../mappers/tool-event-sql.js";
import type { D1Binding } from "@dinqor/worker-runtime";
import type { AgentTool } from "./agent-tool-runtime.js";
import type { AgentImageService } from "./agent-image-service.js";
import type { AgentAttachmentService } from "./agent-attachment-service.js";
import type { AgentTurnRepository } from "../interfaces/agent-run-repository.js";

const layouts = ["stack", "carousel", "grid", "scroll", "compare"];
const maxPages = 40;
const id = { type: "integer", minimum: 1 };
const text = { type: "string", maxLength: 120 };
const properties = {
  title: text,
  subtitle: text,
  layout: { type: "string", enum: layouts },
  expectedCount: {
    ...id,
    maximum: maxPages,
    description: "用户要求的完整页数，不能用已找到的数量代替",
  },
  assetIds: {
    type: "array",
    items: id,
    maxItems: maxPages,
    description: "连续无缺页时按阅读顺序提供素材 ID",
  },
  items: {
    type: "array",
    maxItems: maxPages,
    items: {
      type: "object",
      additionalProperties: false,
      properties: {
        position: { ...id, maximum: maxPages },
        assetId: id,
        attachmentId: id,
        caption: text,
      },
      required: ["position"],
    },
    description:
      "有缺页或混合附件时按真实页码提供，每项只能有 assetId 或 attachmentId。缺页不要前移。",
  },
};
type Page = {
  position: number;
  assetId?: number;
  attachmentId?: number;
  caption?: string;
  missing?: boolean;
};
type Snapshot = {
  kind: "gallery";
  wechatCaption?: string;
  id: string;
  conversationId: number;
  title: string;
  subtitle: string;
  layout: string;
  items: Page[];
};
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const label = (v: unknown) =>
  typeof v === "string" ? v.trim().slice(0, 120) : "";
export function galleryPages(args: Record<string, unknown>, base?: Snapshot) {
  if (args.assetIds && args.items)
    throw new Error("请仅提供 assetIds 或 items");
  const changes: Page[] = Array.isArray(args.assetIds)
    ? args.assetIds.map((assetId, i) => ({ position: i + 1, assetId }))
    : Array.isArray(args.items)
      ? args.items
      : [];
  const count =
    args.expectedCount ??
    Math.max(base?.items.length ?? 0, ...changes.map((p) => p.position));
  if (!positive(count) || count > maxPages || (!changes.length && !base))
    throw new Error("请提供1至40幅图的完整页码和真实素材编号");
  const pages: Page[] = Array.from({ length: count }, (_, i) => ({
    ...base?.items[i],
    position: i + 1,
  }));
  const seen = new Set<number>();
  for (const p of changes) {
    if (
      !positive(p.position) ||
      p.position > count ||
      seen.has(p.position) ||
      positive(p.assetId) === positive(p.attachmentId)
    )
      throw new Error("图片页码重复、越界或来源不唯一");
    seen.add(p.position);
    pages[p.position - 1] = {
      position: p.position,
      caption: label(p.caption),
      ...(positive(p.assetId)
        ? { assetId: p.assetId }
        : { attachmentId: p.attachmentId }),
    };
  }
  if (args.assetIds && changes.length !== count)
    throw new Error("请提供1至40幅图的完整页码和真实素材编号");
  return pages;
}

// Gallery revisions are immutable conversation artifacts. No signed links in D1 or model context.
export class GalleryStore {
  constructor(private db: D1Binding) {}
  async get(
    owner: number,
    conversation: number,
    key: string,
  ): Promise<Snapshot | undefined> {
    const row = await this.db
      .prepare(
        `SELECT m.content FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
      WHERE c.id=? AND c.user_id=? AND m.kind='artifact' AND json_valid(m.content)
      AND json_extract(m.content,'$.kind')='gallery' AND json_extract(m.content,'$.id')=? ORDER BY m.id DESC LIMIT 1`,
      )
      .bind(conversation, owner, key)
      .first<{ content: string }>();
    return row ? JSON.parse(row.content) : undefined;
  }
  async latestPicture(owner: number, conversation: number) {
    const row = await this.db.prepare(`SELECT m.content,m.run_version AS turn FROM agent_message m
      JOIN agent_conversation c ON c.id=m.conversation_id WHERE c.id=? AND c.user_id=? AND m.kind='artifact'
      AND m.role='assistant' AND json_valid(m.content) AND json_extract(m.content,'$.kind')='gallery'
      AND json_type(m.content,'$.wechatCaption')='text' ORDER BY m.id DESC LIMIT 1`)
      .bind(conversation,owner).first<{content:string;turn:number}>();
    return row ? { snapshot: JSON.parse(row.content) as Snapshot, turn: row.turn } : undefined;
  }
  async list(
    owner: number,
    conversation: number,
    query: string,
    before: number,
  ) {
    const rows = await this.db
      .prepare(
        `SELECT e.id, e.run_version AS turn, json_extract(e.data_content,'$.result') AS result
      FROM agent_event e JOIN agent_conversation c ON c.id=e.conversation_id WHERE c.user_id=? AND c.id=? AND e.id<?
      AND e.event_type IN (${toolEventsSql}) AND e.event_type='tool_result' AND json_valid(e.data_content) AND json_extract(e.data_content,'$.tool') IN ('image_generate','image_edit','image_resend','run_python')
      AND instr(lower(e.data_content),lower(?))>0 ORDER BY e.id DESC LIMIT 60`,
      )
      .bind(owner, conversation, before, query)
      .all<{ id: number; turn: number; result: string }>();
    const items = [];
    for (const row of rows.results) {
      const result = JSON.parse(row.result || "null");
      for (const image of [
        result,
        ...[result?.images, result?.deliveredFiles].flatMap((a) =>
          Array.isArray(a) ? a : [],
        ),
      ]) {
        if (
          !image ||
          (image.contentType && !image.contentType.startsWith("image/"))
        )
          continue;
        if (!positive(image.assetId) && !positive(image.attachmentId)) continue;
        items.push({
          turn: row.turn,
          assetId: image.assetId,
          attachmentId: image.attachmentId,
          title: label(image.title || image.name),
          sourceAssetId: image.sourceAssetId,
        });
      }
    }
    const uploads = await this.db
      .prepare(
        `WITH raw AS MATERIALIZED (
          SELECT c.user_id AS userId, CAST(json_extract(j.value,'$.id') AS INTEGER) AS attId
          FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
          JOIN json_each(CASE WHEN json_valid(m.attachments_json) THEN m.attachments_json ELSE '[]' END) j
          WHERE c.id=? AND c.user_id=? AND m.role='user' AND m.attachments_json IS NOT NULL AND m.attachments_json<>'[]'
            AND j.type='object'
        )
        SELECT DISTINCT a.id AS attachmentId, a.name AS title
        FROM raw JOIN agent_attachment a ON a.id=raw.attId AND +a.user_id=raw.userId
        WHERE raw.attId>0 AND a.content_type LIKE 'image/%' AND instr(lower(a.name),lower(?))>0
        ORDER BY a.id DESC LIMIT 40`,
      )
      .bind(conversation, owner, query)
      .all();
    const galleries = await this.db
      .prepare(
        `SELECT json_extract(m.content,'$.id') AS galleryId,json_extract(m.content,'$.title') AS title FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id WHERE c.id=? AND c.user_id=? AND m.kind='artifact' AND json_valid(m.content) AND json_extract(m.content,'$.kind')='gallery' ORDER BY m.id DESC LIMIT 10`,
      )
      .bind(conversation, owner)
      .all();
    return {
      items,
      uploads: uploads.results,
      galleries: galleries.results,
      before: rows.results.length === 60 ? rows.results.at(-1)?.id : null,
    };
  }
}

export function galleryTools(
  store: GalleryStore,
  images: AgentImageService,
  attachments: AgentAttachmentService,
  repository: AgentTurnRepository,
  notify: (id: number, kind: string, data: unknown) => void,
) {
  const tools = new Map<string, AgentTool>();
  for (const [name, description, props, required] of [
    [
      "list_conversation_media",
      "查找本会话历史图片、上传附件和最近图集。query为标题子串，不确定时留空。按标题编号排序而不是完成时间；before翻页。",
      { query: text, before: id },
      [],
    ],
    [
      "get_gallery",
      "读取本会话已有图集页码和素材引用。",
      { galleryId: text },
      ["galleryId"],
    ],
    [
      "preview_wechat_pictures",
      "微信贴图/小绿书效果预览。先用 list_conversation_media 找到本集原图，按阅读顺序传完整素材编号，不重新生成。只在聊天展示，不同步。修改后重新预览。",
      { title: { type: "string", minLength: 1, maxLength: 32 }, caption: { type: "string", minLength: 1, maxLength: 1000, description: "必填纯文本文案，不使用 HTML" },
        assetIds: { type: "array", items: id, minItems: 1, maxItems: 20 }, expectedCount: { ...id, maximum: 20 } },
      ["title", "caption", "assetIds", "expectedCount"],
    ],
    [
      "create_gallery",
      "将已有图片按顺序直接交付为原生图集，支持叠放、轮播、宫格、连续阅读和对比。无需Python或HTML。",
      properties,
      ["title", "expectedCount"],
    ],
    [
      "update_gallery",
      "基于 galleryId 更新指定页码或布局并交付新版本，未改动页保留。",
      { ...properties, galleryId: text },
      ["galleryId"],
    ],
  ] as const) {
    const read = name === "list_conversation_media" || name === "get_gallery";
    tools.set(name, {
      definition: () => ({
        name,
        description,
        readOnly: read,
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: props,
          required: [...required],
        },
      }),
      async execute({ userId, conversationId, runVersion, signal }, args) {
        if (name === "list_conversation_media")
          return {
            ok: true,
            data: await store.list(
              userId,
              conversationId,
              label(args.query),
              positive(args.before) ? args.before : Number.MAX_SAFE_INTEGER,
            ),
          };
        const picture = name === "preview_wechat_pictures";
        if (picture && (typeof args.title !== "string" || !args.title.trim() || args.title.length > 32
          || typeof args.caption !== "string" || !args.caption.trim() || args.caption.length > 1000 || !Array.isArray(args.assetIds)
          || args.assetIds.length !== args.expectedCount || args.assetIds.length > 20
          || new Set(args.assetIds).size !== args.assetIds.length || !args.assetIds.every(positive)))
          return {ok:false, data:{ok:false,error:"请提供标题、文案和本集完整的 1–20 张不重复原图"}};
        const base =
          name === "create_gallery" || picture
            ? undefined
            : await store.get(userId, conversationId, label(args.galleryId));
        if (!picture && name !== "create_gallery" && !base)
          return { ok: false, data: { ok: false, error: "图集不可用" } };
        if (read) return { ok: true, data: base };
        let items: Page[];
        try {
          items = galleryPages(args, base);
        } catch (error) {
          return {
            ok: false,
            data: { ok: false, error: (error as Error).message },
          };
        }
        for (let i = 0; i < items.length; i += 4) {
          signal.throwIfAborted();
          await Promise.all(
            items.slice(i, i + 4).map(async (page) => {
              try {
                const file = page.assetId
                  ? await images.findOwned(userId, page.assetId)
                  : page.attachmentId
                    ? (
                        await attachments.resolveOwned(userId, [
                          page.attachmentId,
                        ])
                      )[0]
                    : null;
                page.missing = picture ? !/^image\/(png|jpeg|jpg|gif|bmp)$/i.test(file?.contentType || "")
                  : !file?.contentType.startsWith("image/");
              } catch {
                page.missing = true;
              }
            }),
          );
        }
        const missingPositions = items
          .filter((p) => p.missing)
          .map((p) => p.position);
        if (picture && missingPositions.length) return { ok:false, data:{ok:false, missingPositions,
          error:"贴图原图缺失或格式不支持，请补齐后再预览"} };
        const available = items.length - missingPositions.length;
        const snapshot: Snapshot = {
          kind: "gallery",
          id: crypto.randomUUID(),
          conversationId,
          title: label(args.title) || base?.title || "图集",
          subtitle: label(args.subtitle ?? base?.subtitle),
          ...(picture ? { wechatCaption: String(args.caption).trim() } : {}),
          layout: picture ? "carousel" : layouts.includes(String(args.layout))
            ? String(args.layout)
            : base?.layout || "stack",
          items,
        };
        signal.throwIfAborted();
        if (available) {
          await repository.saveSpecialMessage(
            userId,
            conversationId,
            runVersion,
            "artifact",
            snapshot,
          );
          notify(
            await repository.appendEvent(
              conversationId,
              runVersion,
              "artifact",
              snapshot,
            ),
            "artifact",
            snapshot,
          );
        }
        console.info("agent.gallery.created", {
          conversationId,
          runVersion,
          available,
          missingPositions,
        });
        return {
          ok: !!available,
          data: {
            ok: !!available,
            ...(picture ? { previewOnly: true, synced: false } : {}),
            galleryId: available ? snapshot.id : undefined,
            title: snapshot.title,
            expectedCount: items.length,
            resolvedCount: available,
            missingPositions,
            partial: !!missingPositions.length,
            status: !available
              ? "FAILED"
              : missingPositions.length
                ? "PARTIAL"
                : "COMPLETED",
          },
        };
      },
    });
  }
  return tools;
}
