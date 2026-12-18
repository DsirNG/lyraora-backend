import type { VerificationMailRepository, VerificationMailResult } from "../interfaces/verification-mail-repository.js";
import { fetchWithServiceBinding, type WorkerServiceBinding } from "@dinqor/worker-runtime";

export interface PlatformIntegrationMailEnvironment {
  PLATFORM_INTEGRATION_SERVICE_URL?: string;
  PLATFORM_INTEGRATION_SERVICE_TOKEN?: string;
  PLATFORM_INTEGRATION_SERVICE?: WorkerServiceBinding;
}

export class PlatformIntegrationMailMapper implements VerificationMailRepository {
  constructor(private readonly env: PlatformIntegrationMailEnvironment) {}

  async test(email: string): Promise<boolean> {
    return await this.send("/internal/platform-integration/mail/reminder", {
      email, subject: "Lyraora · 任务通知测试 / Test notification",
      text: "这是一封任务通知测试邮件。This is a test of your task email settings.",
    }) === "sent";
  }

  deliver(email: string, code: string, purpose: string): Promise<VerificationMailResult> {
    return this.send("/internal/mail/verification-code", { email, code, purpose });
  }

  private async send(path: string, body: Record<string, string>): Promise<VerificationMailResult> {
    if (!this.env.PLATFORM_INTEGRATION_SERVICE_URL || !this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN) {
      return "unconfigured";
    }
    try {
      const endpoint = new URL(path, this.env.PLATFORM_INTEGRATION_SERVICE_URL);
      const response = await fetchWithServiceBinding(this.env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dinqor-service-token": this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN,
        },
        body: JSON.stringify(body), redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok ? "sent" : "failed";
    } catch {
      return "failed";
    }
  }
}
