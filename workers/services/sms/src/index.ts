import {
  apiError,
  createBusinessService,
  type D1Binding,
  type ServiceEnvironment,
  type WorkerExecutionContextLike,
} from "@dinqor/worker-runtime";
import { handleRuntimeSettings, resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { handleSmsRequest } from "./controllers/sms-controller.js";
import { BeeSmsProviderMapper } from "./mappers/beesms-provider-mapper.js";
import { D1SmsMapper } from "./mappers/d1-sms-mapper.js";
import { HeroSmsProviderMapper } from "./mappers/herosms-provider-mapper.js";
import { PointsMapper } from "./mappers/sms-billing.js";
import { SmsService } from "./services/sms-service.js";

export interface SmsEnvironment extends ServiceEnvironment {
  DB: D1Binding;
  CORE_SERVICE_URL?: string;
  CORE_SERVICE_TOKEN?: string;
  CORE_SERVICE?: { fetch(request: Request): Promise<Response> };
  HERO_SMS_ENABLED?: string;
  HERO_SMS_API_KEY?: string;
  HERO_SMS_BASE_URL?: string;
  BEE_SMS_ENABLED?: string;
  BEE_SMS_API_KEY?: string;
  BEE_SMS_BASE_URL?: string;
  SMS_PRICE_MARKUP_PERCENT?: string;
}

function parseMarkupPercent(raw: string | undefined): number {
  const value = Number(raw ?? "0");
  if (!Number.isFinite(value)) return 0;
  return Math.min(500, Math.max(0, Math.round(value)));
}

function createSmsService(env: SmsEnvironment): SmsService {
  const heroEnabled = env.HERO_SMS_ENABLED === "true";
  const beeEnabled = env.BEE_SMS_ENABLED === "true";
  return new SmsService(new D1SmsMapper(env.DB), new HeroSmsProviderMapper(env), {
    providers: {
      herosms: new HeroSmsProviderMapper(env),
      bee: new BeeSmsProviderMapper(env),
    },
    providerEnabled: { herosms: heroEnabled, bee: beeEnabled },
    markupPercent: parseMarkupPercent(env.SMS_PRICE_MARKUP_PERCENT),
    billing: new PointsMapper(env),
    enabled: heroEnabled,
  });
}

const smsWorker = createBusinessService<SmsEnvironment>("sms", async (request, env) => {
  const runtimeResponse = await handleRuntimeSettings(request, env, "sms");
  if (runtimeResponse) return runtimeResponse;
  try {
    env = await resolveRuntimeSettings(env, "sms");
  } catch (error) {
    console.error(
      "sms runtime settings resolution failed",
      error instanceof Error ? error.message : "unknown error",
    );
    return apiError(503, "Runtime settings are unavailable");
  }
  const response = await handleSmsRequest(request, createSmsService(env));
  if (response) return response;
  return apiError(404, "接口不存在");
});

export default {
  async scheduled(_event: unknown, env: SmsEnvironment) {
    await new PointsMapper(env).recover();
    const resolved = await resolveRuntimeSettings(env, "sms");
    if (resolved.HERO_SMS_ENABLED !== "true" && resolved.BEE_SMS_ENABLED !== "true") return;
    const service = createSmsService(resolved);
    for (const row of await new D1SmsMapper(env.DB).pending()) {
      try {
        await service.get(row.user_id, row.id);
      } catch {
        console.error("sms.status_check_pending");
      }
    }
  },
  async fetch(request: Request, env: SmsEnvironment, context: WorkerExecutionContextLike): Promise<Response> {
    return smsWorker.fetch(request, env, context);
  },
};
