import type { D1Binding } from "@dinqor/worker-runtime";
import { pointsExpiryStatements } from "./points-expiry.js";

// A cumulative refund target makes reordered and duplicated deliveries harmless.
export async function applySmsPoints(db: D1Binding, user: number, key: string, amount: number, refund: number | null) {
  const change =
    refund === null
      ? db
          .prepare(
            `INSERT INTO sms_points(charge_key,user_id,amount)
        SELECT ?,user_id,? FROM sms_available_points WHERE user_id=? AND sms_balance>=? AND NOT EXISTS(SELECT 1 FROM sms_points_void WHERE charge_key=?)
        ON CONFLICT(charge_key) DO NOTHING`,
          )
          .bind(key, amount, user, amount, key)
      : db
          .prepare(
            `UPDATE sms_points SET refunded=? WHERE charge_key=? AND user_id=? AND amount=? AND refunded<?
        AND EXISTS(SELECT 1 FROM sys_user_points WHERE user_id=?)`,
          )
          .bind(refund, key, user, amount, refund, user);
  const voids =
    refund === amount
      ? [
          db
            .prepare(
              `INSERT INTO sms_points_void(charge_key,user_id,amount)
    SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM sms_points WHERE charge_key=?)
    ON CONFLICT(charge_key) DO NOTHING`,
            )
            .bind(key, user, amount, key),
        ]
      : [];
  await db.batch([...pointsExpiryStatements(db, user), ...voids, change]);
  const row = await db
    .prepare("SELECT amount, refunded FROM sms_points WHERE charge_key=? AND user_id=?")
    .bind(key, user)
    .first<{ amount: number; refunded: number }>();
  if (
    !row &&
    refund === amount &&
    (await db
      .prepare("SELECT 1 FROM sms_points_void WHERE charge_key=? AND user_id=? AND amount=?")
      .bind(key, user, amount)
      .first())
  )
    return 200;
  if (!row) return refund === null ? 402 : 409;
  return row.amount === amount && (refund === null ? row.refunded === 0 : row.refunded >= refund) ? 200 : 409;
}
