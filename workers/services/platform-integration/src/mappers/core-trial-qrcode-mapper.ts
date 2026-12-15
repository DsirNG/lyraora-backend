import {
  fetchWithServiceBinding,
  resolveOutgoingServiceToken,
  type WorkerServiceBinding,
} from "@dinqor/worker-runtime";
import type { TrialQrcodeGenerator } from "../interfaces/miniprogram-release-repository.js";
import { MiniprogramReleaseError } from "../services/miniprogram-release-service.js";

interface CoreTrialQrcodeEnvironment {
  CORE_SERVICE?: WorkerServiceBinding;
  CORE_SERVICE_URL?: string;
  CORE_SERVICE_TOKEN?: string;
  CLUSTER_INTERNAL_SECRET?: string;
}

/** Requests a permanent trial-environment mini-program QR code from Core's WeChat credential owner. */
export class CoreTrialQrcodeMapper implements TrialQrcodeGenerator {
  constructor(
    private readonly env: CoreTrialQrcodeEnvironment,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async generateTrialQrcode(page = "pages/main/index"): Promise<string> {
    const base =
      this.env.CORE_SERVICE_URL?.trim() ||
      (this.env.CORE_SERVICE ? "https://core.internal" : "");
    const token = await resolveOutgoingServiceToken(
      this.env.CORE_SERVICE_TOKEN,
      this.env.CLUSTER_INTERNAL_SECRET,
      "core",
    );
    if (!base || !token) {
      throw new MiniprogramReleaseError(503, "核心微信凭据服务尚未配置");
    }

    let url: URL;
    try {
      url = new URL("/internal/v1/wechat/miniapp/trial-qrcode", base);
    } catch {
      throw new MiniprogramReleaseError(503, "核心微信凭据服务地址不合法");
    }

    let response: Response;
    try {
      response = await fetchWithServiceBinding(
        this.env.CORE_SERVICE,
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-dinqor-service-token": token,
          },
          body: JSON.stringify({ page }),
          redirect: "manual",
          signal: AbortSignal.timeout(12_000),
        },
        this.fetcher,
      );
    } catch {
      throw new MiniprogramReleaseError(502, "调用微信体验版二维码生成服务失败，请稍后重试");
    }

    const payload: unknown = await response.json().catch(() => null);
    const obj =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : null;
    const data =
      obj?.data && typeof obj.data === "object" && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : null;
    if (response.ok && obj?.code === 200 && typeof data?.qrcodeDataUrl === "string") {
      return data.qrcodeDataUrl;
    }
    const message =
      typeof obj?.message === "string" && obj.message.trim()
        ? obj.message.trim().slice(0, 200)
        : "体验版小程序码自动生成失败，请确认管理端已配置微信 AppSecret";
    throw new MiniprogramReleaseError(
      response.status >= 400 && response.status < 600 ? response.status : 502,
      message,
    );
  }
}
