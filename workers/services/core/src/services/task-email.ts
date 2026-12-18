import type { TaskEmailDelivery, TaskEmailRepository } from "../interfaces/task-email.js";
import type { VerificationCodeService } from "./verification-code-service.js";

type Owner = { id: number; email: string | null };
export class TaskEmailError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class TaskEmailService {
  constructor(
    private readonly repo: TaskEmailRepository,
    private readonly codes: VerificationCodeService,
    private readonly delivery: TaskEmailDelivery,
  ) {}

  async settings(owner: Owner) {
    return { ...await this.repo.read(owner.id), accountEmail: owner.email };
  }

  async recipient(owner: Owner, event: "completed" | "failed") {
    const prefs = await this.repo.read(owner.id);
    return { enabled: prefs[event], email: prefs[event] ? prefs.customEmail || owner.email : null };
  }

  async update(owner: Owner, body: Record<string, unknown>) {
    if (body.action === "test") {
      const email = (await this.repo.read(owner.id)).customEmail || owner.email;
      if (!email) throw new TaskEmailError(400, "Save a notification email first");
      if (!await this.delivery.test(email)) throw new TaskEmailError(503, "Test delivery unavailable");
      return { sent: true };
    }
    const email = typeof body.customEmail === "string" ? body.customEmail.trim().toLowerCase() : null;
    if (body.customEmail !== null && (!email || email.length > 254 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email))) {
      throw new TaskEmailError(400, "Invalid notification email");
    }
    // Notification codes cannot authorize login, another user, or another address.
    const key = "task-email:" + owner.id + ":" + email;
    if (body.action === "code" && email) {
      if (await this.codes.send(email, key, "task") !== "sent") throw new TaskEmailError(503, "Verification delivery unavailable");
      return { sent: true };
    }
    if (body.action !== "save" || typeof body.completed !== "boolean" || typeof body.failed !== "boolean"
      || ((body.completed || body.failed) && !email && !owner.email)) {
      throw new TaskEmailError(400, "Invalid notification settings");
    }
    if (email && email !== (await this.repo.read(owner.id)).customEmail) {
      if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code) || !await this.codes.verify(key, body.code)) {
        throw new TaskEmailError(422, "Invalid or expired verification code");
      }
    }
    await this.repo.save(owner.id, { customEmail: email, completed: body.completed, failed: body.failed });
    return this.settings(owner);
  }
}
