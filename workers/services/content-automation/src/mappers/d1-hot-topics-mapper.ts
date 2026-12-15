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
  items_json: string | null;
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
    // Persist only the board projection, never arbitrary source fields. One atomic
    // statement also avoids publishing a header before its items are available.
    const payload = items.map(({ rank, title, normalizedTitle, url, hot, hotLabel, tag, category, evidence }) =>
      ({ rank, title, normalizedTitle, url, hot, hotLabel, tag, category, evidence }));
    const inserted = await this.db.prepare(`INSERT INTO hot_topic_snapshot
      (platform, board_name, fetched_at, item_count, created_at, items_json)
      SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS
        (SELECT 1 FROM hot_topic_snapshot WHERE platform=? AND fetched_at=?) RETURNING id`)
      .bind(board.platform, board.boardName, board.fetchedAt, items.length, new Date().toISOString(),
        JSON.stringify(payload), board.platform, board.fetchedAt).first<{ id: number }>();
    if (inserted) return inserted.id;
    const existing = await this.db.prepare(`SELECT id FROM hot_topic_snapshot
      WHERE platform=? AND fetched_at=? ORDER BY id DESC LIMIT 1`)
      .bind(board.platform, board.fetchedAt).first<{ id: number }>();
    if (!existing) throw new Error("hot topic snapshot insert failed");
    return existing.id;
  }

  async latestAndBaselineSnapshots(): Promise<Map<HotTopicPlatform, StoredHotTopicSnapshot[]>> {
    // Seek one latest row and the closest candidate on either side of the
    // one-hour target per platform. Preserve second precision and newer ties.
    const platforms = HOT_TOPIC_PLATFORMS.map(() => "(?)").join(",");
    const { results: snapshotRows } = await this.db.prepare(`
      WITH platforms(platform) AS (VALUES ${platforms}),
      latest AS MATERIALIZED (
        SELECT s.id, s.platform, s.fetched_at, unixepoch(s.fetched_at)-? AS target,
          unixepoch(s.fetched_at)-? AS newest, r.cutoff
        FROM platforms p CROSS JOIN (SELECT COALESCE(MAX(expired_before),'') cutoff FROM hot_topic_refresh_state) r
        JOIN hot_topic_snapshot s ON s.id=(SELECT id FROM hot_topic_snapshot
          WHERE platform=p.platform AND fetched_at>=r.cutoff ORDER BY fetched_at DESC,id DESC LIMIT 1)
      ), candidates AS (
        SELECT l.platform, l.target, (SELECT id FROM hot_topic_snapshot WHERE platform=l.platform
          AND fetched_at>=l.cutoff AND fetched_at < strftime('%Y-%m-%dT%H:%M:%S',l.target+1,'unixepoch')
          ORDER BY fetched_at DESC,id DESC LIMIT 1) id FROM latest l
        UNION ALL
        SELECT l.platform, l.target, (SELECT id FROM hot_topic_snapshot WHERE platform=l.platform
          AND fetched_at >= MAX(l.cutoff, strftime('%Y-%m-%dT%H:%M:%S',l.target+1,'unixepoch'))
          AND fetched_at < strftime('%Y-%m-%dT%H:%M:%S',l.newest+1,'unixepoch')
          ORDER BY unixepoch(fetched_at),fetched_at DESC,id DESC LIMIT 1) FROM latest l
      ), best AS (
        SELECT c.platform, s.id, ROW_NUMBER() OVER (PARTITION BY c.platform
          ORDER BY ABS(unixepoch(s.fetched_at)-c.target),s.fetched_at DESC,s.id DESC) AS pos
        FROM candidates c JOIN hot_topic_snapshot s ON s.id=c.id
      ), picked AS (
        SELECT id FROM latest UNION ALL
        SELECT COALESCE(b.id, (SELECT id FROM hot_topic_snapshot WHERE platform=l.platform
          AND fetched_at>=l.cutoff ORDER BY fetched_at DESC,id DESC LIMIT 1 OFFSET 1))
        FROM latest l LEFT JOIN best b ON b.platform=l.platform AND b.pos=1
      )
      SELECT s.id,s.platform,s.board_name,s.fetched_at,s.items_json FROM picked p
      JOIN hot_topic_snapshot s ON s.id=p.id ORDER BY s.platform,s.fetched_at DESC,s.id DESC`)
      .bind(...HOT_TOPIC_PLATFORMS, HOT_TOPIC_BASELINE_TARGET_AGE_MS / 1000,
        HOT_TOPIC_BASELINE_MIN_AGE_MS / 1000).all<SnapshotRow>();
    const perPlatform = new Map<HotTopicPlatform, StoredHotTopicSnapshot[]>();
    const pickedById = new Map<number, StoredHotTopicSnapshot>();
    for (const row of snapshotRows) {
      if (!PLATFORM_SET.has(row.platform)) continue;
      const platform = row.platform as HotTopicPlatform;
      const snapshot: StoredHotTopicSnapshot = {
        id: row.id, platform, boardName: row.board_name, fetchedAt: row.fetched_at,
        items: row.items_json == null ? [] : JSON.parse(row.items_json),
      };
      const pair = perPlatform.get(platform) ?? [];
      pair.push(snapshot);
      perPlatform.set(platform, pair);
      if (row.items_json == null) pickedById.set(row.id, snapshot);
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
    const platforms = HOT_TOPIC_PLATFORMS.map(() => "(?)").join(",");
    const row = await this.db.prepare(`WITH platforms(platform) AS (VALUES ${platforms})
      SELECT MAX((SELECT fetched_at FROM hot_topic_snapshot WHERE platform=p.platform
        AND fetched_at >= (SELECT COALESCE(MAX(expired_before),'') FROM hot_topic_refresh_state)
        ORDER BY fetched_at DESC LIMIT 1)) AS fetched_at FROM platforms p`)
      .bind(...HOT_TOPIC_PLATFORMS).first<{ fetched_at: string | null }>();
    return row?.fetched_at ?? null;
  }

  async pruneSnapshots(cutoffIso: string): Promise<number> {
    // One legacy board can cascade to 50 items with three indexes each. Drain
    // only one per round; compact boards have no children. D1 enforces FKs.
    const results = await this.db.batch([
      this.db.prepare(`UPDATE hot_topic_refresh_state SET expired_before=? WHERE id=1
        AND (expired_before IS NULL OR expired_before<?)`).bind(cutoffIso, cutoffIso),
      this.db.prepare(`DELETE FROM hot_topic_snapshot WHERE id IN (SELECT id FROM hot_topic_snapshot
        WHERE items_json IS NULL AND fetched_at<? ORDER BY fetched_at LIMIT 1)`).bind(cutoffIso),
      this.db.prepare(`DELETE FROM hot_topic_snapshot WHERE id IN (SELECT id FROM hot_topic_snapshot
        WHERE items_json IS NOT NULL AND fetched_at<? ORDER BY fetched_at LIMIT 30)`).bind(cutoffIso),
    ]);
    return results[1].meta.changes + results[2].meta.changes;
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
