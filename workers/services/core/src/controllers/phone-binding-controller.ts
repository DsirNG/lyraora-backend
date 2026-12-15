import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { SmsLoginError } from "../interfaces/sms-login.js";
import type { IdentityUser } from "../interfaces/identity-repository.js";
import { PhoneBindingError, type PhoneBindingService } from "../services/phone-binding-service.js";
import type { SmsLoginService } from "../services/sms-login-service.js";
import { readJsonObject } from "./http-input.js";

const MAX_BODY_BYTES = 4096;

type RateLimitRule = { namespace: string; identifier: string; limit: number };

export interface PhoneBindingControllerDependencies {
  phoneBinding: PhoneBindingService;
  resolveSmsService(): Promise<SmsLoginService>;
  passwordPepper?: string;
  enforceLimits(request: Request, rules: RateLimitRule[]): Promise<Response | null>;
  createTokenResponse(user: IdentityUser): Promise<Response>;
  grantRegistrationPoints(userId: number): Promise<void>;
}

function requestIp(request: Request): string {
  return request.headers.get("x-dinqor-client-ip")?.trim().slice(0, 128) || "unknown";
}

function configuredPepper(value?: string): string | null {
  return typeof value === "string" && new TextEncoder().encode(value).byteLength >= 32
    ? value
    : null;
}

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  if (response.status === 429 && !response.headers.has("retry-after")) {
    response.headers.set("retry-after", "60");
  }
  return response;
}

export async function handlePhoneBindingRequest(
  request: Request,
  dependencies: PhoneBindingControllerDependencies,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== "/api/auth/phone/bind" && path !== "/api/auth/phone/confirm-link") {
    return null;
  }
  if (request.method !== "POST") {
    return noStore(apiError(405, "请求方法不支持"));
  }

  const ip = requestIp(request);
  const limited = await dependencies.enforceLimits(request, [
    { namespace: "phone-bind-ip", identifier: ip, limit: 20 },
  ]);
  if (limited) return noStore(limited);

  const body = await readJsonObject(request, MAX_BODY_BYTES);
  if (body instanceof Response) return noStore(body);

  try {
    if (path === "/api/auth/phone/bind") {
      const smsService = await dependencies.resolveSmsService();
      const outcome = await dependencies.phoneBinding.bindPhone(
        {
          pendingBindToken: body.pendingBindToken,
          phone: body.phone,
          code: body.code,
          challenge: body.challenge,
          consent: body.consent,
        },
        smsService,
        ip,
        configuredPepper(dependencies.passwordPepper),
      );
      if (outcome.kind === "needs_confirm_link") {
        return noStore(jsonResponse({
          code: 200,
          message: "success",
          data: {
            accessToken: null,
            refreshToken: null,
            tokenType: "Bearer",
            expiresIn: 0,
            userInfo: null,
            needsConfirmLink: true,
            confirmLinkToken: outcome.confirmLinkToken,
            linkTarget: {
              nickname: outcome.targetNickname,
              phoneMasked: outcome.phoneMasked,
            },
            identityType: outcome.identityType,
            identityDisplay: outcome.identityDisplay,
          },
        }));
      }
      if (outcome.createdNewUser) {
        await dependencies.grantRegistrationPoints(outcome.user.id);
      }
      return noStore(await dependencies.createTokenResponse(outcome.user));
    }

    const linkedUser = await dependencies.phoneBinding.confirmLink(body.confirmLinkToken);
    return noStore(await dependencies.createTokenResponse(linkedUser));
  } catch (error) {
    if (error instanceof PhoneBindingError || error instanceof SmsLoginError) {
      return noStore(apiError(error.status, error.message));
    }
    return noStore(apiError(503, "手机号绑定服务暂不可用，请稍后重试"));
  }
}
