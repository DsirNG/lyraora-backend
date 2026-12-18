import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  AgentTtsAzureReservation,
  AgentTtsQuotaRepositoryPort,
  AgentTtsUsageRecord,
  AgentTtsUsageStatus,
} from "../interfaces/agent-tts.js";

interface IdRow {
  id: number;
}

/**
 * D1 usage ledger for voice replies. Azure reservations are a single
 * conditional INSERT ... SELECT ... WHERE, so the monthly budget (with the
 * owner reserve already applied by the service) and the per-user daily cap
 * are checked and spent atomically: concurrent clicks cannot overspend
 * the same remaining characters. Only reserved/success Azure rows count;
 * marking a row failed releases its characters.
 */
export class D1AgentTtsQuotaMapper implements AgentTtsQuotaRepositoryPort {
  constructor(private readonly db: D1Binding) {}

  async reserveAzure(reservation: AgentTtsAzureReservation): Promise<number | null> {
    const row = await this.db
      .prepare(
        `INSERT INTO agent_tts_usage (user_id, provider, voice, chars, status, created_at)
         SELECT ?, 'azure', ?, ?, 'reserved', ?
         WHERE (
           SELECT COALESCE(SUM(chars), 0) FROM agent_tts_usage
           WHERE provider = 'azure' AND status IN ('reserved', 'success')
             AND created_at >= ? AND created_at < ?
         ) + ? <= ?
         AND (
           ? IS NULL OR (
             SELECT COALESCE(SUM(chars), 0) FROM agent_tts_usage
             WHERE provider = 'azure' AND status IN ('reserved', 'success')
               AND user_id = ? AND created_at >= ? AND created_at < ?
           ) + ? <= ?
         )
         RETURNING id`,
      )
      .bind(
        reservation.userId,
        reservation.voice,
        reservation.chars,
        reservation.nowIso,
        reservation.monthStart,
        reservation.monthEnd,
        reservation.chars,
        reservation.allowedMonthlyChars,
        reservation.dailyCharCap,
        reservation.userId,
        reservation.dayStart,
        reservation.dayEnd,
        reservation.chars,
        reservation.dailyCharCap,
      )
      .first<IdRow>();
    return row?.id ?? null;
  }

  async recordUsage(record: AgentTtsUsageRecord): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO agent_tts_usage (user_id, provider, voice, chars, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(record.userId, record.provider, record.voice, record.chars, record.status, record.nowIso)
      .first<IdRow>();
    if (!row) throw new Error("agent_tts_usage insert returned no row");
    return row.id;
  }

  async markUsage(id: number, status: Exclude<AgentTtsUsageStatus, "reserved">): Promise<void> {
    await this.db
      .prepare("UPDATE agent_tts_usage SET status = ? WHERE id = ? AND status = 'reserved'")
      .bind(status, id)
      .run();
  }
}
