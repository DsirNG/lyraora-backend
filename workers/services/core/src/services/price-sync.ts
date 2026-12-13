import type { D1Binding } from "@dinqor/worker-runtime";
import {
  exchange,
  feeds,
  officialText,
  parsePrices,
  type Vendor,
  type Quote,
} from "../mappers/official-prices.js";
const columns = [
  "input_milli_per_1k_token",
  "output_milli_per_1k_token",
  "cached_milli_per_1k_token",
  "cached_write_milli_per_1k_token",
];
const vector = "json_array(" + columns.join(",") + ")";
const valid = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0.01 && n <= 100;
export class PriceSync {
  constructor(private db: D1Binding) {}
  async state() {
    const all = async (sql: string) =>
      (await this.db.prepare(sql).all<Record<string, unknown>>()).results ?? [];
    const [config, rows, history, logs] = await Promise.all([
      all("SELECT * FROM billing_sync_config WHERE id=1"),
      all(
        `SELECT q.*,p.billing_mode,p.enabled,${vector} AS current FROM billing_official_price q LEFT JOIN billing_model_price p ON p.model=q.model WHERE p.billing_mode IS NULL OR p.billing_mode='TOKEN' ORDER BY q.model`,
      ),
      all("SELECT * FROM billing_price_history ORDER BY id DESC LIMIT 80"),
      all("SELECT * FROM billing_sync_log ORDER BY id DESC LIMIT 10"),
    ]);
    const cfg = config[0];
    return {
      config: cfg,
      history,
      logs,
      feeds,
      rows: rows.map((row) => {
        const q: Quote = JSON.parse(String(row.quote));
        const fx = q.currency === "CNY" ? 1 : Number(cfg.fx ?? cfg.last_fx);
        const current = JSON.parse(String(row.current)) as (number | null)[];
        const proposed = q.rates.map((x, i) =>
          x === null
            ? (current[i] ?? 0)
            : Math.round(x * fx * Number(row.factor ?? cfg.factor) * 10),
        );
        const blocked =
          !fx ||
          !proposed[0] ||
          !proposed[1] ||
          proposed.some((x, i) => q.rates[i] && !x) ||
          !!row.missing ||
          row.enabled === 0;
        const review = current.some(
          (x, i) => x !== null && Math.abs(proposed[i] - x) > x * 0.3,
        );
        return {
          ...row,
          model: String(row.model),
          following: row.following,
          seen: row.seen,
          factor: row.factor,
          quote: q,
          current,
          proposed,
          blocked,
          review,
        };
      }),
    };
  }
  async run() {
    const status: Record<string, string | number> = {};
    const seen = new Date().toISOString();
    let fxOk = false;
    try {
      const fx = await exchange();
      await this.db
        .prepare("UPDATE billing_sync_config SET last_fx=? WHERE id=1")
        .bind(fx)
        .run();
      fxOk = true;
    } catch {
      status.fx = "unavailable";
    }
    await Promise.all(
      (Object.keys(feeds) as Vendor[]).map(async (v) => {
        try {
          const items = parsePrices(v, await officialText(feeds[v]));
          if (!items.length) throw new Error("empty");
          await this.db.batch([
            this.db
              .prepare(
                "UPDATE billing_official_price SET missing=1 WHERE provider=?",
              )
              .bind(v),
            ...items.map((q) =>
              this.db
                .prepare(
                  `INSERT INTO billing_official_price(model,provider,quote,seen) SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM billing_model_price WHERE model=? AND billing_mode='REQUEST') ON CONFLICT(model) DO UPDATE SET quote=excluded.quote,seen=excluded.seen,missing=0 WHERE provider=excluded.provider`,
                )
                .bind(q.model, v, JSON.stringify(q), seen, q.model),
            ),
          ]);
          status[v] = items.length;
        } catch {
          status[v] = "unavailable";
        }
      }),
    );
    const state = await this.state();
    let updated = 0;
    for (const r of state.rows)
      if (
        r.seen === seen &&
        r.following &&
        !r.blocked &&
        !r.review &&
        (r.quote.currency === "CNY" || fxOk || state.config.fx) &&
        r.current[0] !== null &&
        String(r.current) !== String(r.proposed)
      ) {
        const result = await this.db
          .prepare(
            `UPDATE billing_model_price SET ${columns.map((k) => k + "=?").join(",")},updated_at=CURRENT_TIMESTAMP WHERE model=? AND enabled=1 AND billing_mode='TOKEN' AND ${vector}=? AND EXISTS(SELECT 1 FROM billing_official_price WHERE model=? AND following=1 AND seen=? AND missing=0 AND factor IS ?) AND EXISTS(SELECT 1 FROM billing_sync_config WHERE factor=? AND fx IS ?)`,
          )
          .bind(
            ...r.proposed,
            String(r.model),
            JSON.stringify(r.current),
            String(r.model),
            seen,
            r.factor as number | null,
            Number(state.config.factor),
            state.config.fx as number | null,
          )
          .run();
        updated += result.meta?.changes ?? 0;
      }
    await this.db
      .prepare("INSERT INTO billing_sync_log(detail) VALUES(?)")
      .bind(JSON.stringify({ ...status, updated }))
      .run();
  }
  async change(body: Record<string, unknown>) {
    const { action, model, factor, fx } = body;
    if (action === "sync") {
      await this.run();
      return true;
    }
    if (
      action === "config" &&
      valid(factor) &&
      (fx === null || (valid(fx) && fx >= 4 && fx <= 12))
    ) {
      await this.db
        .prepare("UPDATE billing_sync_config SET factor=?,fx=? WHERE id=1")
        .bind(Number(factor), fx === null ? null : Number(fx))
        .run();
      return true;
    }
    if (typeof model !== "string") return false;
    if (action === "rollback" && Number.isSafeInteger(body.id)) {
      const h = await this.db
        .prepare(
          "SELECT previous,replacement FROM billing_price_history WHERE id=? AND model=?",
        )
        .bind(Number(body.id), model)
        .first<{ previous: string; replacement: string }>();
      if (!h) return false;
      const res = await this.db.batch([
        this.db
          .prepare(
            `UPDATE billing_model_price SET ${columns.map((k) => k + "=?").join(",")},updated_at=CURRENT_TIMESTAMP WHERE model=? AND billing_mode='TOKEN' AND ${vector}=?`,
          )
          .bind(...JSON.parse(h.previous), model, h.replacement),
        this.db
          .prepare(
            "UPDATE billing_official_price SET following=0 WHERE model=? AND changes()=1",
          )
          .bind(model),
      ]);
      return res[0].meta?.changes === 1;
    }
    const r = (await this.state()).rows.find((x) => x.model === model);
    if (!r) return false;
    if (
      action === "lock" ||
      (action === "factor" && (factor === null || valid(factor)))
    ) {
      await this.db
        .prepare(
          "UPDATE billing_official_price SET following=0,factor=CASE WHEN ? THEN ? ELSE factor END WHERE model=?",
        )
        .bind(
          action === "factor" ? 1 : 0,
          valid(factor) ? Number(factor) : null,
          model,
        )
        .run();
      return true;
    }
    if (
      action !== "apply" ||
      r.blocked ||
      Date.now() - Date.parse(String(r.seen)) > 36 * 3600000 ||
      JSON.stringify(body.proposed) !== JSON.stringify(r.proposed) ||
      JSON.stringify(body.current) !== JSON.stringify(r.current)
    )
      return false;
    const stmt =
      r.current[0] === null
        ? this.db
            .prepare(
              `INSERT OR IGNORE INTO billing_model_price(model,${columns.join(",")},billing_mode,enabled) VALUES(?,?,?,?,?,'TOKEN',1)`,
            )
            .bind(model, ...r.proposed)
        : this.db
            .prepare(
              `UPDATE billing_model_price SET ${columns.map((k) => k + "=?").join(",")},updated_at=CURRENT_TIMESTAMP WHERE model=? AND enabled=1 AND billing_mode='TOKEN' AND ${vector}=?`,
            )
            .bind(...r.proposed, model, JSON.stringify(r.current));
    const result = await this.db.batch([
      stmt,
      this.db
        .prepare(
          "UPDATE billing_official_price SET following=1 WHERE model=? AND changes()=1",
        )
        .bind(model),
    ]);
    return result[0].meta?.changes === 1;
  }
}
