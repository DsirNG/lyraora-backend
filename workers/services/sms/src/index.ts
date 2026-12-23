import {
  apiError,
  createBusinessService,
  type D1Binding,
  type ServiceEnvironment,
  type WorkerExecutionContextLike,
} from "@dinqor/worker-runtime";
import { handleRuntimeSettings, resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { handleSmsRequest } from "./controllers/sms-controller.js";
import { D1SmsMapper } from "./mappers/d1-sms-mapper.js";
import { HeroSmsProviderMapper } from "./mappers/herosms-provider-mapper.js";
import { SmsService } from "./services/sms-service.js";

export interface SmsEnvironment extends ServiceEnvironment {
  DB: D1Binding;
  HERO_SMS_ENABLED?: string;
  HERO_SMS_API_KEY?: string;
  HERO_SMS_BASE_URL?: string;
}

function createSmsService(env: SmsEnvironment): SmsService {
  return new SmsService(new D1SmsMapper(env.DB), new HeroSmsProviderMapper(env), {
    enabled: env.HERO_SMS_ENABLED === "true",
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
  async fetch(
    request: Request,
    env: SmsEnvironment,
    context: WorkerExecutionContextLike,
  ): Promise<Response> {
    return smsWorker.fetch(request, env, context);
  },
};
