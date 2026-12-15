import { fetchWithServiceBinding, type D1Binding } from '@dinqor/worker-runtime';
import type { ContentNotificationBroadcastEnvironment } from './content-notification-broadcast-mapper.js';

/** Deliver durable ledger events; the Content service deduplicates by ledger ID. */
export class AdminPointsNotificationMapper {
  constructor(private readonly db: D1Binding, private readonly env: ContentNotificationBroadcastEnvironment) {}
  async flush(): Promise<void> {
    if (!this.env.CONTENT_AUTOMATION_SERVICE_TOKEN || !this.env.CONTENT_AUTOMATION_SERVICE_URL) return;
    const rows = await this.db.prepare(`SELECT l.id,l.user_id AS userId,l.balance_delta AS delta,l.balance_after AS balance,l.remark
      FROM admin_points_notification n JOIN points_ledger l ON l.id=n.ledger_id WHERE n.delivered=0 ORDER BY l.id LIMIT 30`)
      .all<{id:number;userId:number;delta:number;balance:number;remark:string}>();
    for (const row of rows.results) {
      try {
        const response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE,
          new URL('/internal/content/notifications',this.env.CONTENT_AUTOMATION_SERVICE_URL), {
          method:'POST', headers:{'content-type':'application/json','x-dinqor-service-token':this.env.CONTENT_AUTOMATION_SERVICE_TOKEN},
          signal:AbortSignal.timeout(5000), body:JSON.stringify({userId:row.userId,type:'POINTS_ADJUSTED',title:'积分变更 / Points updated',
            message:`${row.delta > 0 ? '+' : ''}${row.delta / 1000} · ${row.balance / 1000} · ${row.remark}`,resourceType:'admin-points',resourceId:row.id})
        });
        if (!response.ok) continue;
        const payload = await response.json() as {id?:number};
        if (!Number.isSafeInteger(payload.id) || Number(payload.id)<1) continue;
        await this.db.prepare('UPDATE admin_points_notification SET delivered=1 WHERE ledger_id=?').bind(row.id).run();
      } catch { /* Keep the outbox pending; the scheduled job retries without changing balances. */ }
    }
  }
}
