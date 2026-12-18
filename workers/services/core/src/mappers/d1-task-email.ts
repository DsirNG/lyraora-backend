import type { D1Binding } from "@dinqor/worker-runtime";
import type { TaskEmailPreferences, TaskEmailRepository } from "../interfaces/task-email.js";

export class D1TaskEmail implements TaskEmailRepository {
  constructor(private readonly db: D1Binding) {}

  async read(id: number) {
    const row = await this.db.prepare(
      "SELECT custom_email, completed, failed FROM task_email_preferences WHERE user_id = ?",
    ).bind(id).first<{ custom_email: string | null; completed: number; failed: number }>();
    return { customEmail: row?.custom_email ?? null, completed: row?.completed === 1, failed: row?.failed === 1 };
  }

  async save(id: number, prefs: TaskEmailPreferences) {
    await this.db.prepare(
      'INSERT INTO task_email_preferences (user_id, custom_email, completed, failed) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(user_id) DO UPDATE SET custom_email = excluded.custom_email, completed = excluded.completed, failed = excluded.failed',
    ).bind(id, prefs.customEmail, Number(prefs.completed), Number(prefs.failed)).run();
  }
}
