import type { D1Binding } from '@dinqor/worker-runtime';
import type { SmsLoginRepository } from '../interfaces/sms-login.js';
import type { IdentityUser } from '../interfaces/identity-repository.js';

const userColumns = `id, username, nickname, email, avatar, openid, phone_hash AS phoneHash,
  phone_masked AS phoneMasked, role, tier, tier_expires_at AS tierExpiresAt,
  status, created_at AS createdAt, auth_version AS authVersion`;
export class D1SmsLoginMapper implements SmsLoginRepository {
  constructor(private readonly db: D1Binding) {}
  async cleanup(now: number) {
    await this.db.batch([
      this.db.prepare('DELETE FROM auth_sms_challenge WHERE expires_at <= ?').bind(now),
      this.db.prepare('DELETE FROM auth_sms_limit WHERE expires_at <= ?').bind(now),
    ]);
  }
  async budget(key: string, expires: number, limit: number) {
    return Boolean(await this.db.prepare(`INSERT INTO auth_sms_limit(key,count,expires_at) VALUES (?,1,?)
      ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE count < ? RETURNING key`)
      .bind(key, expires, limit).first());
  }
  async reserve(hash: string, id: string, now: number) {
    return Boolean(await this.db.prepare(`INSERT INTO auth_sms_challenge(phone_hash,id,expires_at,next_send_at,attempts,state)
      VALUES (?,?,?,?,0,'sending') ON CONFLICT(phone_hash) DO UPDATE SET
      id=excluded.id,expires_at=excluded.expires_at,next_send_at=excluded.next_send_at,attempts=0,state='sending'
      WHERE auth_sms_challenge.next_send_at <= ? AND
      (auth_sms_challenge.state='sent' OR auth_sms_challenge.expires_at <= ?) RETURNING id`)
      .bind(hash,id,now+300000,now+60000,now,now).first());
  }
  async sent(id: string) { await this.db.prepare("UPDATE auth_sms_challenge SET state='sent' WHERE id=? AND state='sending'").bind(id).run(); }
  async discard(id: string) { await this.db.prepare('DELETE FROM auth_sms_challenge WHERE id=?').bind(id).run(); }
  async claim(hash: string, id: string, now: number) {
    return Boolean(await this.db.prepare(`UPDATE auth_sms_challenge SET state='checking',attempts=attempts+1
      WHERE phone_hash=? AND id=? AND expires_at>? AND state='sent' AND attempts<5 RETURNING id`)
      .bind(hash,id,now).first());
  }
  async release(id: string) { await this.db.prepare("UPDATE auth_sms_challenge SET state='sent' WHERE id=? AND state='checking'").bind(id).run(); }
  async consume(id: string, now: number) {
    return Boolean(await this.db.prepare("DELETE FROM auth_sms_challenge WHERE id=? AND state='checking' AND expires_at>? RETURNING id").bind(id,now).first());
  }
  findUser(hash: string) { return this.db.prepare(`SELECT ${userColumns} FROM sys_user WHERE phone_hash=?`).bind(hash).first<IdentityUser>(); }
  createUser(hash: string, masked: string, username: string, nickname: string) {
    // A unique phone hash makes simultaneous successful first logins converge on one account.
    return this.db.prepare(`INSERT INTO sys_user(username,nickname,phone_hash,phone_masked,role,status,registration_grant_pending)
      VALUES (?,?,?,?,'USER',1,1) ON CONFLICT DO NOTHING RETURNING ${userColumns}`)
      .bind(username,nickname,hash,masked).first<IdentityUser>();
  }
  async backfillPhoneMasked(userId: number, masked: string) {
    await this.db.prepare("UPDATE sys_user SET phone_masked = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND phone_masked IS NULL")
      .bind(masked, userId).run();
  }
}
