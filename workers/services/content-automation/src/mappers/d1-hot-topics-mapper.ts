import type { D1Binding } from "@dinqor/worker-runtime";
import {
  HOT_TOPIC_BASELINE_MIN_AGE_MS,
  HOT_TOPIC_BASELINE_TARGET_AGE_MS,
  HOT_TOPIC_PLATFORMS,
  type HotTopic,
  type HotTopicPlatform,
  type HotTopicsRepository,
  type RawHotTopicBoard,
  type SavedHotTopicRow,
  type StoredHotTopicItem,
  type StoredHotTopicSnapshot,
} from "../interfaces/hot-topics.js";

interface SnapshotRow {
  id: number;
  platform: string;
  board_name: string;
  fetched_at: string;
  /** 0 = 最新 / 上一轮（pick_rank 1 / 2），1 = 约 1 小时前的对比基准。 */
  pick_kind: number;
  pick_rank: number;
}

interface ItemRow {
  snapshot_id: number;
  evidence_json: string | null;
  rank: number;
  title: string;
  normalized_title: string;
  url: string;
  hot: number | null;
  hot_label: string;
  tag: string | null;
  category: string | null;
}

interface SavedRow {
  id: number;
  owner_id: number;
  platform: string;
  normalized_title: string;
  topic_json: string;
  created_at: string;
}

const PLATFORM_SET = new Set<string>(HOT_TOPIC_PLATFORMS);

/** Content Automation 自有 D1 上的热榜快照与用户保存选题。 */
export class D1HotTopicsMapper implements HotTopicsRepository {
  constructor(private readonly db: D1Binding) {}

  async saveSnapshot(board: RawHotTopicBoard, items: StoredHotTopicItem[]): Promise<number> {
    const existing = await this.db
      .prepare(
        "SELECT id FROM hot_topic_snapshot WHERE platform = ? AND fetched_at = ? ORDER BY id DESC LIMIT 1",
      )
      .bind(board.platform, board.fetchedAt)
      .first<{ id: number }>();
    if (existing) return existing.id;

    const inserted = await this.db
      .prepare(
        `INSERT INTO hot_topic_snapshot (platform, board_name, fetched_at, item_count, created_at)
         VALUES (?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(board.platform, board.boardName, board.fetchedAt, items.length, new Date().toISOString())
      .first<{ id: number }>();
    if (!inserted) throw new Error("hot topic snapshot insert failed");
    if (items.length > 0) {
      await this.db.batch(
        items.map((item) =>
          this.db
            .prepare(
              `INSERT OR IGNORE INTO hot_topic_item
                 (snapshot_id, platform, rank, title, normalized_title, url, hot, hot_label, tag, category, evidence_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              inserted.id,
              board.platform,
              item.rank,
              item.title,
              item.normalizedTitle,
              item.url,
              item.hot,
              item.hotLabel,
              item.tag,
              item.category,
              item.evidence ? JSON.stringify(item.evidence) : null,
            ),
        ),
      );
    }
    return inserted.id;
  }

  async latestAndBaselineSnapshots(): Promise<Map<HotTopicPlatform, StoredHotTopicSnapshot[]>> {
    // 一条查询取齐每平台的最新、上一轮与对比基准，避免逐平台往返：
    // - ranked 窗口按 (platform, fetched_at DESC) 索引取每平台最近两轮；
    // - baseline 在 fetched_at <= 最新-45min 的范围内（同一索引的范围扫描，
    //   且快照只保留 48h、10 分钟一轮，每平台至多约 288 份），
    //   取 fetched_at 最接近「最新-1h」的一份，等距时取较新的一份。
    const placeholders = HOT_TOPIC_PLATFORMS.map(() => "?").join(", ");
    const { results: snapshotRows } = await this.db
      .prepare(
        `WITH ranked AS (
           SELECT id, platform, board_name, fetched_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY platform ORDER BY fetched_at DESC, id DESC
                  ) AS rn
           FROM hot_topic_snapshot
           WHERE platform IN (${placeholders})
         ),
         latest AS (SELECT * FROM ranked WHERE rn = 1),
         baseline AS (
           SELECT s.id, s.platform, s.board_name, s.fetched_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY s.platform
                    ORDER BY ABS(unixepoch(s.fetched_at) - (unixepoch(l.fetched_at) - ?)) ASC,
                             s.fetched_at DESC, s.id DESC
                  ) AS brn
           FROM hot_topic_snapshot s
           JOIN latest l ON l.platform = s.platform
           WHERE unixepoch(s.fetched_at) <= unixepoch(l.fetched_at) - ?
         )
         SELECT id, platform, board_name, fetched_at, 0 AS pick_kind, rn AS pick_rank
         FROM ranked WHERE rn <= 2
         UNION ALL
         SELECT id, platform, board_name, fetched_at, 1 AS pick_kind, 1 AS pick_rank
         FROM baseline WHERE brn = 1`,
      )
      .bind(
        ...HOT_TOPIC_PLATFORMS,
        Math.round(HOT_TOPIC_BASELINE_TARGET_AGE_MS / 1000),
        Math.round(HOT_TOPIC_BASELINE_MIN_AGE_MS / 1000),
      )
      .all<SnapshotRow>();

    // 每平台组装 [最新, 基准 ?? 上一轮]；没有足够旧的基准时退回上一轮，
    // 只有一轮时只返回最新（服务层据此判定无对比）。
    const grouped = new Map<
      HotTopicPlatform,
      { latest?: StoredHotTopicSnapshot; previous?: StoredHotTopicSnapshot; baseline?: StoredHotTopicSnapshot }
    >();
    for (const row of snapshotRows) {
      if (!PLATFORM_SET.has(row.platform)) continue;
      const platform = row.platform as HotTopicPlatform;
      const snapshot: StoredHotTopicSnapshot = {
        id: row.id,
        platform,
        boardName: row.board_name,
        fetchedAt: row.fetched_at,
        items: [],
      };
      const group = grouped.get(platform) ?? {};
      if (row.pick_kind === 1) group.baseline = snapshot;
      else if (row.pick_rank === 1) group.latest = snapshot;
      else group.previous = snapshot;
      grouped.set(platform, group);
    }

    const perPlatform = new Map<HotTopicPlatform, StoredHotTopicSnapshot[]>();
    const pickedById = new Map<number, StoredHotTopicSnapshot>();
    for (const [platform, group] of grouped) {
      if (!group.latest) continue;
      const pair = [group.latest, group.baseline ?? group.previous].filter(
        (snapshot): snapshot is StoredHotTopicSnapshot => Boolean(snapshot),
      );
      perPlatform.set(platform, pair);
      for (const snapshot of pair) pickedById.set(snapshot.id, snapshot);
    }
    if (pickedById.size === 0) return perPlatform;

    const itemPlaceholders = [...pickedById.keys()].map(() => "?").join(", ");
    const { results: itemRows } = await this.db
      .prepare(
        `SELECT snapshot_id, rank, title, normalized_title, url, hot, hot_label, tag, category, evidence_json
         FROM hot_topic_item WHERE snapshot_id IN (${itemPlaceholders}) ORDER BY snapshot_id, rank`,
      )
      .bind(...pickedById.keys())
      .all<ItemRow>();
    for (const row of itemRows) {
      pickedById.get(row.snapshot_id)?.items.push({
        rank: row.rank,
        title: row.title,
        normalizedTitle: row.normalized_title,
        url: row.url,
        hot: row.hot,
        hotLabel: row.hot_label,
        tag: row.tag,
        category: row.category,
        ...(row.evidence_json ? { evidence: JSON.parse(row.evidence_json) } : {}),
      });
    }
    return perPlatform;
  }

  async latestSnapshotFetchedAt(): Promise<string | null> {
    const placeholders = HOT_TOPIC_PLATFORMS.map(() => "?").join(", ");
    const row = await this.db
      .prepare(
        `SELECT MAX(fetched_at) AS fetched_at FROM hot_topic_snapshot
         WHERE platform IN (${placeholders})`,
      )
      .bind(...HOT_TOPIC_PLATFORMS)
      .first<{ fetched_at: string | null }>();
    return row?.fetched_at ?? null;
  }

  async pruneSnapshots(cutoffIso: string): Promise<number> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `DELETE FROM hot_topic_item WHERE snapshot_id IN
             (SELECT id FROM hot_topic_snapshot WHERE fetched_at < ?)`,
        )
        .bind(cutoffIso),
      this.db.prepare("DELETE FROM hot_topic_snapshot WHERE fetched_at < ?").bind(cutoffIso),
    ]);
    return results[1]?.meta.changes ?? 0;
  }

  async claimRefresh(nowIso: string, minIntervalMs: number, force: boolean): Promise<boolean> {
    await this.db
      .prepare(
        "INSERT OR IGNORE INTO hot_topic_refresh_state (id, last_attempt_at, last_success_at) VALUES (1, NULL, NULL)",
      )
      .run();
    const cutoffIso = new Date(Date.parse(nowIso) - minIntervalMs).toISOString();
    const result = force
      ? await this.db
          .prepare("UPDATE hot_topic_refresh_state SET last_attempt_at = ? WHERE id = 1")
          .bind(nowIso)
          .run()
      : await this.db
          .prepare(
            `UPDATE hot_topic_refresh_state SET last_attempt_at = ?
             WHERE id = 1 AND (last_attempt_at IS NULL OR last_attempt_at <= ?)`,
          )
          .bind(nowIso, cutoffIso)
          .run();
    return result.meta.changes === 1;
  }

  async markRefreshSuccess(nowIso: string): Promise<void> {
    await this.db
      .prepare("UPDATE hot_topic_refresh_state SET last_success_at = ? WHERE id = 1")
      .bind(nowIso)
      .run();
  }

  async lastRefreshAttemptAt(): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT last_attempt_at FROM hot_topic_refresh_state WHERE id = 1")
      .first<{ last_attempt_at: string | null }>();
    return row?.last_attempt_at ?? null;
  }

  async saveTopic(
    ownerId: number,
    topic: HotTopic,
    normalizedTitle: string,
    nowIso: string,
  ): Promise<{ row: SavedHotTopicRow; alreadySaved: boolean }> {
    const existing = await this.findSaved(ownerId, topic.platform, normalizedTitle);
    if (existing) {
      // 重复保存只刷新选题快照内容，不改变收藏顺序（created_at 不动）。
      await this.db
        .prepare(
          "UPDATE hot_topic_saved SET title = ?, topic_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
        )
        .bind(topic.title, JSON.stringify(topic), nowIso, existing.id, ownerId)
        .run();
      return { row: { ...existing, topic }, alreadySaved: true };
    }
    const inserted = await this.db
      .prepare(
        `INSERT OR IGNORE INTO hot_topic_saved
           (owner_id, platform, normalized_title, title, topic_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(ownerId, topic.platform, normalizedTitle, topic.title, JSON.stringify(topic), nowIso, nowIso)
      .run();
    const row = await this.findSaved(ownerId, topic.platform, normalizedTitle);
    if (!row) throw new Error("hot topic save failed");
    // 并发下 INSERT OR IGNORE 可能输给另一请求，此时同样视为已保存。
    return { row, alreadySaved: inserted.meta.changes === 0 };
  }

  async listSaved(ownerId: number, limit: number): Promise<SavedHotTopicRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, owner_id, platform, normalized_title, topic_json, created_at
         FROM hot_topic_saved WHERE owner_id = ?
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .bind(ownerId, Math.max(1, Math.min(500, limit)))
      .all<SavedRow>();
    return results
      .map((row) => this.toSavedRow(row))
      .filter((row): row is SavedHotTopicRow => row !== null);
  }

  async deleteSaved(ownerId: number, savedId: number): Promise<boolean> {
    const result = await this.db
      .prepare("DELETE FROM hot_topic_saved WHERE id = ? AND owner_id = ?")
      .bind(savedId, ownerId)
      .run();
    return result.meta.changes === 1;
  }

  async deleteSavedByKey(
    ownerId: number,
    platform: HotTopicPlatform,
    normalizedTitle: string,
  ): Promise<boolean> {
    const result = await this.db
      .prepare(
        "DELETE FROM hot_topic_saved WHERE owner_id = ? AND platform = ? AND normalized_title = ?",
      )
      .bind(ownerId, platform, normalizedTitle)
      .run();
    return result.meta.changes === 1;
  }

  private async findSaved(
    ownerId: number,
    platform: HotTopicPlatform,
    normalizedTitle: string,
  ): Promise<SavedHotTopicRow | null> {
    const row = await this.db
      .prepare(
        `SELECT id, owner_id, platform, normalized_title, topic_json, created_at
         FROM hot_topic_saved
         WHERE owner_id = ? AND platform = ? AND normalized_title = ? LIMIT 1`,
      )
      .bind(ownerId, platform, normalizedTitle)
      .first<SavedRow>();
    return row ? this.toSavedRow(row) : null;
  }

  private toSavedRow(row: SavedRow): SavedHotTopicRow | null {
    if (!PLATFORM_SET.has(row.platform)) return null;
    try {
      const topic = JSON.parse(row.topic_json) as HotTopic;
      return {
        id: row.id,
        ownerId: row.owner_id,
        platform: row.platform as HotTopicPlatform,
        normalizedTitle: row.normalized_title,
        topic,
        createdAt: row.created_at,
      };
    } catch {
      console.warn("hot-topics.saved.corrupt_row", { savedId: row.id });
      return null;
    }
  }
}
