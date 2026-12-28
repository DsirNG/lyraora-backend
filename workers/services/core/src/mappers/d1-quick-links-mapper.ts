import type { D1Binding } from "@dinqor/worker-runtime";
import type { QuickLinkRecord, QuickLinkRepository } from "../interfaces/quick-links.js";

interface QuickLinkRow {
  id: string;
  title: string;
  url: string;
  description: string;
  category: string;
  icon_url: string | null;
  sort_order: number;
  enabled: number;
  created_by: number;
  updated_by: number;
  created_at: number;
  updated_at: number;
}

const COLUMNS =
  "id, title, url, description, category, icon_url, sort_order, enabled, created_by, updated_by, created_at, updated_at";

function mapRow(row: QuickLinkRow): QuickLinkRecord {
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    description: row.description ?? "",
    category: row.category ?? "",
    iconUrl: row.icon_url ?? null,
    sortOrder: Number(row.sort_order ?? 0),
    enabled: Number(row.enabled) === 1,
    createdBy: Number(row.created_by ?? 0),
    updatedBy: Number(row.updated_by ?? 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export class D1QuickLinksMapper implements QuickLinkRepository {
  constructor(private readonly db: D1Binding) {}

  async listPublic(): Promise<QuickLinkRecord[]> {
    const result = await this.db
      .prepare(
        `SELECT ${COLUMNS} FROM quick_links WHERE enabled = 1 ORDER BY sort_order ASC, created_at ASC, id ASC`,
      )
      .all<QuickLinkRow>();
    return (result.results ?? []).map(mapRow);
  }

  async listAll(): Promise<QuickLinkRecord[]> {
    const result = await this.db
      .prepare(
        `SELECT ${COLUMNS} FROM quick_links ORDER BY sort_order ASC, created_at ASC, id ASC`,
      )
      .all<QuickLinkRow>();
    return (result.results ?? []).map(mapRow);
  }

  async count(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS total FROM quick_links")
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }

  async findById(id: string): Promise<QuickLinkRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${COLUMNS} FROM quick_links WHERE id = ? LIMIT 1`)
      .bind(id)
      .first<QuickLinkRow>();
    return row ? mapRow(row) : null;
  }

  async findByUrl(url: string): Promise<QuickLinkRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${COLUMNS} FROM quick_links WHERE url = ? LIMIT 1`)
      .bind(url)
      .first<QuickLinkRow>();
    return row ? mapRow(row) : null;
  }

  async create(record: QuickLinkRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO quick_links (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.title,
        record.url,
        record.description,
        record.category,
        record.iconUrl,
        record.sortOrder,
        record.enabled ? 1 : 0,
        record.createdBy,
        record.updatedBy,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async update(record: QuickLinkRecord): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE quick_links
         SET title = ?, url = ?, description = ?, category = ?, icon_url = ?, sort_order = ?, enabled = ?, updated_by = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        record.title,
        record.url,
        record.description,
        record.category,
        record.iconUrl,
        record.sortOrder,
        record.enabled ? 1 : 0,
        record.updatedBy,
        record.updatedAt,
        record.id,
      )
      .run();
    return Number(result.meta?.changes ?? 0) > 0;
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.db
      .prepare("DELETE FROM quick_links WHERE id = ?")
      .bind(id)
      .run();
    return Number(result.meta?.changes ?? 0) > 0;
  }
}
