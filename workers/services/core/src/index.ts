import { routeControlPlane, seedConfigCenter, type ConfigCenterConnection } from "./mappers/config-center-mapper.js";
import { PriceSync } from "./services/price-sync.js";
import { handleCloudCredentialImport } from "./controllers/cloud-credential-controller.js";
import { HttpPhoneCredentialMapper } from "./mappers/http-phone-credential-mapper.js";
import { CloudCredentialService } from "./services/cloud-credential-service.js";
import { handleServiceRegistryRequest } from "./controllers/service-registry-controller.js";
import { handleCursorThemeRequest } from "./controllers/cursor-theme-controller.js";
import { CursorThemeService, normalizeCursorTier } from "./services/cursor-theme-service.js";
import { D1CursorThemeMapper } from "./mappers/d1-cursor-theme-mapper.js";
import { effectiveIdentityTier } from "./services/identity-tier.js";
import { handleQuickLinksRequest } from "./controllers/quick-links-controller.js";
import { QuickLinksService } from "./services/quick-links-service.js";
import { D1QuickLinksMapper } from "./mappers/d1-quick-links-mapper.js";
import { handleCloudflareAccountRequest } from "./controllers/cloudflare-account-controller.js";
import { ServiceRegistryService } from "./services/service-registry-service.js";
import { D1ServiceRegistryMapper } from "./mappers/d1-service-registry-mapper.js";
import { HttpServiceHealthMapper } from "./mappers/http-service-health-mapper.js";
import {
  handleRuntimeSettings,
  resolveRuntimeSettings,
} from "@dinqor/worker-runtime/settings";
import { handleAdminOperationsRequest } from "./controllers/admin-operations-controller.js";
import { handleInternalClusterTrafficRequest } from "./controllers/internal-cluster-controller.js";
import { AdminOperationsService } from "./services/admin-operations-service.js";
import { ClusterTrafficService } from "./services/cluster-traffic-service.js";
import { D1AdminOperationsMapper } from "./mappers/d1-admin-operations-mapper.js";
import { D1ClusterTrafficMapper } from "./mappers/d1-cluster-traffic-mapper.js";
import { AdminPointsNotificationMapper } from "./mappers/admin-points-notification-mapper.js";
import {
  apiError,
  createBusinessService,
  fetchWithServiceBinding,
  isManagementAuthRoute,
  jsonResponse,
  serviceDiagnosticsResponse,
  verifyServiceRequestToken,
  type D1Binding,
  type ServiceEnvironment,
  type WorkerServiceBinding,
} from "@dinqor/worker-runtime";
import { signJwtToken } from "./auth.js";
import { handleAdminSettingsRequest } from "./admin.js";
import { handleIdentityAuthRequest, resolveCurrentUser } from "./controllers/identity-auth-controller.js";
import { handleIdentitySessionRequest } from "./controllers/identity-session-controller.js";
import { userInfo } from "./controllers/identity-view.js";
import {
  handleInternalAgentAuthResolve,
  handleInternalAgentModelConfig,
} from "./controllers/internal-agent-controller.js";
import { handleBlogAgentModelRequest } from "./controllers/blog-agent-model-controller.js";
import { handleAgentRecitationRequest } from "./controllers/agent-recitation-controller.js";
import { handleInternalPaymentRequest } from "./controllers/internal-payment-controller.js";
import { handleInternalWechatMiniappRequest } from "./controllers/internal-wechat-miniapp-controller.js";
import { handleProfileOverviewRequest } from "./controllers/profile-overview-controller.js";
import { handleUserAdminRequest } from "./controllers/user-admin-controller.js";
import { handleQrLoginRequest } from "./controllers/qr-login-controller.js";
import { handlePaymentHandoffRequest } from "./controllers/payment-handoff-controller.js";
import { PaymentHandoffService } from "./services/payment-handoff-service.js";
import { RedisPaymentHandoffMapper } from "./mappers/redis-payment-handoff-mapper.js";
import { handleAdminNotificationRequest } from "./controllers/admin-notification-controller.js";
import { handleIdentityAccountRequest } from "./controllers/identity-account-controller.js";
import { handleWechatAuthRequest } from "./controllers/wechat-auth-controller.js";
import { handleIdentityMeRequest, handleIdentityProfileRequest } from "./controllers/identity-profile-controller.js";
import { handleRecitationRequest } from "./controllers/recitation-controller.js";
import { handleOssSmokeTestRequest } from "./controllers/oss-smoke-test-controller.js";
import { handleRecitationWorkerRequest } from "./controllers/recitation-worker-controller.js";
import type { IdentityUser } from "./interfaces/identity-repository.js";
import { D1IdentityMapper } from "./mappers/d1-identity-mapper.js";
import { ContentManagedBlogCountMapper } from "./mappers/content-managed-blog-count-mapper.js";
import { D1FeatureModelConfigMapper } from "./mappers/d1-feature-model-config-mapper.js";
import { D1ModelProviderMapper } from "./mappers/d1-model-provider-mapper.js";
import { D1ProfileOverviewMapper } from "./mappers/d1-profile-overview-mapper.js";
import { D1UserAdminMapper } from "./mappers/d1-user-admin-mapper.js";
import { D1BillingMapper } from "./mappers/d1-billing-mapper.js";
import { WechatCodeExchangeMapper } from "./mappers/wechat-code-exchange-mapper.js";
import { RedisQrLoginMapper } from "./mappers/redis-qr-login-mapper.js";
import { WechatLoginQrMapper } from "./mappers/wechat-login-qr-mapper.js";
import { handleBillStudioRequest } from "./controllers/bill-studio-controller.js";
import { handleTaskEmail } from "./controllers/task-email.js";
import { D1TaskEmail } from "./mappers/d1-task-email.js";
import { TaskEmailService } from "./services/task-email.js";
import { RedisVerificationCodeMapper } from "./mappers/redis-verification-code-mapper.js";
import { PlatformIntegrationMailMapper } from "./mappers/platform-integration-mail-mapper.js";
import { RedisWechatPendingLoginMapper } from "./mappers/redis-wechat-pending-login-mapper.js";
import { ContentNotificationBroadcastMapper } from "./mappers/content-notification-broadcast-mapper.js";
import { D1VirtualPaySettingsMapper } from "./mappers/d1-virtual-pay-settings-mapper.js";
import { D1RecitationMapper } from "./mappers/d1-recitation-mapper.js";
import { OssRecitationAudioMapper } from "./mappers/oss-recitation-audio-mapper.js";
import { DashScopeRecitationAsrMapper } from "./mappers/dashscope-recitation-asr-mapper.js";
import { D1AgentRecitationMapper } from "./mappers/d1-agent-recitation-mapper.js";
import { D1PaymentEntitlementMapper } from "./mappers/d1-payment-entitlement-mapper.js";
import { IdentityAuthService, hasVerifiedPhoneAccess } from "./services/identity-auth-service.js";
import { IdentityAccountService } from "./services/identity-account-service.js";
import { PhoneBindingService } from "./services/phone-binding-service.js";
import { RedisPhoneBindingMapper } from "./mappers/redis-phone-binding-mapper.js";
import { handlePhoneBindingRequest } from "./controllers/phone-binding-controller.js";
import { IdentityProfileService } from "./services/identity-profile-service.js";
import { IdentitySessionService } from "./services/identity-session-service.js";
import { ProfileOverviewService } from "./services/profile-overview-service.js";
import { ModelProviderService } from "./services/model-provider-service.js";
import { FeatureModelConfigService } from "./services/feature-model-config-service.js";
import { WechatCredentialService } from "./services/wechat-credential-service.js";
import { VirtualPaySettingsService } from "./services/virtual-pay-settings-service.js";
import { UserAdminService } from "./services/user-admin-service.js";
import { BillingService } from "./services/billing-service.js";
import { QrLoginService } from "./services/qr-login-service.js";
import { WechatLoginService } from "./services/wechat-login-service.js";
import { WechatAccountBindingService } from "./services/wechat-account-binding-service.js";
import { VerificationCodeService } from "./services/verification-code-service.js";
import { NotificationDiagnosticService } from "./services/notification-diagnostic-service.js";
import { RecitationService } from "./services/recitation-service.js";
import { RecitationAudioService } from "./services/recitation-audio-service.js";
import { RecitationAsrWorkerService } from "./services/recitation-asr-worker-service.js";
import { resolveFeatureModelGateway } from "./services/model-gateway-service.js";
import { BlogAgentModelService } from "./services/blog-agent-model-service.js";
import { FeatureBlogAgentModelCandidateMapper } from "./mappers/feature-blog-agent-model-candidate-mapper.js";
import { CoreBlogAgentModelMapper } from "./mappers/core-blog-agent-model-mapper.js";
import { AgentRecitationService } from "./services/agent-recitation-service.js";
import { PaymentEntitlementService } from "./services/payment-entitlement-service.js";
import { WechatPaymentIdentityService } from "./services/wechat-payment-identity-service.js";
import { grantRegistrationPoints, handleBillingRequest } from "./billing.js";
import { hashPassword } from "./password.js";
import {
  consumeFixedWindow,
  hasRedisCredentials,
  probeRedisHealth,
} from "./redis.js";

import { handleSmsLoginRequest } from "./controllers/sms-login-controller.js";
import { SmsLoginService } from "./services/sms-login-service.js";
import { D1SmsLoginMapper } from "./mappers/d1-sms-login-mapper.js";
import { AliyunSmsProvider } from "./mappers/aliyun-sms-provider.js";
import { SmsLoginError, type SmsLoginSettings } from "./interfaces/sms-login.js";
import { handleAuthenticatorRequest } from "./controllers/authenticator-controller.js";
import { AuthenticatorService } from "./services/authenticator-service.js";
import { D1AuthenticatorMapper } from "./mappers/d1-authenticator-mapper.js";
import { AesAuthenticatorCipher } from "./mappers/authenticator-cipher.js";
import { handleSystemLogAdminRequest } from "./controllers/system-log-controller.js";
import { D1SystemLogMapper } from "./mappers/d1-system-log-mapper.js";
import { SystemLogService } from "./services/system-log-service.js";

interface CoreEnvironment extends ServiceEnvironment, SmsLoginSettings, ConfigCenterConnection {
  ADMIN_LOG_URL?: string;
  LOG_OPERATOR_TOKEN?: string;
  STORAGE_SERVICE_URL?: string;
  STORAGE_SERVICE_TOKEN?: string;
  STORAGE_ADMIN_TOKEN?: string;
  SERVICE_REGISTRY_ALLOWED_HOSTS?: string;
  DB: D1Binding;
  JWT_SECRET?: string;
  AUTH_PASSWORD_PEPPER?: string;
  JWT_ACCESS_TTL_SECONDS?: string;
  JWT_REFRESH_TTL_SECONDS?: string;
  AUTH_REFRESH_PROTOCOL_ENABLED?: string;
  AUTH_REFRESH_ENCRYPTION_KEY?: string;
  AUTH_REFRESH_SESSION_TTL_SECONDS?: string;
  AUTH_REFRESH_GRACE_SECONDS?: string;
  AUTH_REFRESH_RETENTION_HOURS?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  PLATFORM_INTEGRATION_SERVICE_URL?: string;
  PLATFORM_INTEGRATION_SERVICE_TOKEN?: string;
  PLATFORM_INTEGRATION_SERVICE?: WorkerServiceBinding;
  CONTENT_AUTOMATION_SERVICE_URL?: string;
  CONTENT_AUTOMATION_SERVICE_TOKEN?: string;
  CONTENT_AUTOMATION_SERVICE?: WorkerServiceBinding;
  WECHAT_MINIAPP_APP_ID?: string;
  WECHAT_MINIAPP_APP_SECRET?: string;
  WECHAT_MINIAPP_LOGIN_PAGE?: string;
  WECHAT_MINIAPP_ENV_VERSION?: string;
  WECHAT_MINIAPP_CODE2SESSION_URL?: string;
  WECHAT_MINIAPP_PHONE_BIND_REQUIRED?: string;
  WECHAT_CREDENTIAL_ENCRYPTION_KEY?: string;
  MODEL_PROVIDER_ENCRYPTION_KEY?: string;
  AUTHENTICATOR_ENCRYPTION_KEY?: string;
  ADMIN_MODEL_GATEWAY_ENABLED?: string;
  BLOG_AGENT_WEB_SEARCH_ENABLED?: string;
  RECITATION_ENABLED?: string;
  RECITATION_MAX_AUDIO_BYTES?: string;
  RECITATION_WORKER_BATCH_SIZE?: string;
  RECITATION_STALE_CLAIM_SECONDS?: string;
  RECITATION_OSS_OBJECT_PREFIX?: string;
  ALIYUN_OSS_ENDPOINT?: string;
  ALIYUN_OSS_BUCKET?: string;
  ALIYUN_OSS_LEGACY_BUCKET?: string;
  ALIYUN_OSS_REGION?: string;
  ALIYUN_OSS_ACCESS_KEY_ID?: string;
  ALIYUN_OSS_ACCESS_KEY_SECRET?: string;
  BILL_RENDERER_URL?: string;
  BILL_RENDERER_TOKEN?: string;
}

type UserRow = IdentityUser;

const DEFAULT_JWT_TTL_SECONDS = 604800;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function configuredPositiveInteger(value: string | undefined, fallback: number): number {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function refreshSettings(env: CoreEnvironment) {
  return {
    jwtSecret: env.JWT_SECRET,
    allowUnboundWechat: env.WECHAT_MINIAPP_PHONE_BIND_REQUIRED !== "true",
    refreshProtocolEnabled: env.AUTH_REFRESH_PROTOCOL_ENABLED,
    refreshEncryptionKey: env.AUTH_REFRESH_ENCRYPTION_KEY,
    accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS,
    refreshTtlSeconds: env.JWT_REFRESH_TTL_SECONDS,
    refreshSessionTtlSeconds: env.AUTH_REFRESH_SESSION_TTL_SECONDS,
    refreshGraceSeconds: env.AUTH_REFRESH_GRACE_SECONDS,
    refreshRetentionHours: env.AUTH_REFRESH_RETENTION_HOURS,
  };
}

function requestIp(request: Request): string {
  return request.headers.get("x-dinqor-client-ip")?.trim().slice(0, 128) || "unknown";
}

async function enforceAuthLimits(
  request: Request,
  env: CoreEnvironment,
  rules: Array<{ namespace: string; identifier: string; limit: number }>,
): Promise<Response | null> {
  if (!hasRedisCredentials(env)) return apiError(503, "身份服务限流尚未配置");
  for (const rule of rules) {
    const decision = await consumeFixedWindow(env, rule.namespace, rule.identifier, rule.limit, 60);
    if (!decision.allowed) {
      const retryAfter = Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000));
      const limited = apiError(429, "操作过于频繁，请稍后再试");
      limited.headers.set("retry-after", String(retryAfter));
      return limited;
    }
  }
  return null;
}

async function resolveWechatPhoneBindRequired(env: CoreEnvironment): Promise<boolean> {
  if (env.WECHAT_MINIAPP_PHONE_BIND_REQUIRED === "true") return true;
  try {
    const resolved = await resolveRuntimeSettings(env, "core");
    return resolved.WECHAT_MINIAPP_PHONE_BIND_REQUIRED === "true";
  } catch {
    return env.WECHAT_MINIAPP_PHONE_BIND_REQUIRED === "true";
  }
}

async function createTokenResponse(
  user: UserRow,
  env: CoreEnvironment,
  sessions: IdentitySessionService,
): Promise<Response> {
  if (!hasVerifiedPhoneAccess(user, { allowUnboundWechat: env.WECHAT_MINIAPP_PHONE_BIND_REQUIRED !== "true" })) {
    return apiError(403, "请先绑定已验证手机号");
  }
  if (!env.JWT_SECRET || new TextEncoder().encode(env.JWT_SECRET).byteLength < 32) {
    return apiError(503, "身份服务尚未配置");
  }
  const stateful = env.AUTH_REFRESH_PROTOCOL_ENABLED === "true";
  let issued: Awaited<ReturnType<IdentitySessionService["issueRefreshSession"]>> = null;
  try {
    issued = await sessions.issueRefreshSession(user.id, refreshSettings(env));
  } catch {
    return apiError(503, "身份服务尚未配置");
  }
  const accessTtlSeconds = configuredPositiveInteger(env.JWT_ACCESS_TTL_SECONDS,
    stateful ? 1800 : DEFAULT_JWT_TTL_SECONDS);
  const refreshTtlSeconds = configuredPositiveInteger(
    env.JWT_REFRESH_TTL_SECONDS,
    DEFAULT_JWT_TTL_SECONDS,
  );
  const version = user.authVersion ?? 0;
  const accessToken = await signJwtToken(
    String(user.id), env.JWT_SECRET,
    { role: user.role, ver: version, type: "access", ...(issued ? { sid: issued.sid } : {}) },
    accessTtlSeconds,
  );
  const refreshToken = issued?.refreshToken ?? await signJwtToken(
    String(user.id), env.JWT_SECRET, { ver: version, type: "refresh" }, refreshTtlSeconds,
  );
  return success({
    accessToken,
    refreshToken,
    tokenType: "Bearer",
    expiresIn: accessTtlSeconds,
    userInfo: userInfo(user),
    needsEmailBinding: !user.email,
    pendingBind: false,
    pendingPhoneBind: false,
    pendingBindToken: null,
  });
}

export async function handleAdminAuth(request: Request, env: CoreEnvironment): Promise<Response> {
  const url = new URL(request.url);
  if (!isManagementAuthRoute(request.method, url.pathname)) return apiError(404, "Route not found");
  const headers = new Headers();
  for (const name of ["authorization", "content-type", "accept-language", "x-dinqor-client-ip", "x-trace-id", "x-request-id"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return await handleCoreRequest(new Request(request, { headers }), env, true) ?? apiError(404, "Route not found");
}

async function handleCoreRequest(
  request: Request,
  env: CoreEnvironment,
  adminAuth = false,
): Promise<Response | null> {
  try {
    // Read-only identity checks use deployment trust roots and live account/revocation state.
    // They must not depend on unrelated runtime configuration or its decryption.
    const url = new URL(request.url);
    const identityMapper = new D1IdentityMapper(env.DB);
    const identityAuth = new IdentityAuthService(identityMapper, {
      allowUnboundWechat: async () => !(await resolveWechatPhoneBindRequired(env)),
    });
    const internalAuthResolve = await handleInternalAgentAuthResolve(request, env, identityAuth);
    if (internalAuthResolve) return internalAuthResolve;
    const identityAuthResponse = await handleIdentityAuthRequest(request, env, identityAuth, adminAuth);
    if (identityAuthResponse) return identityAuthResponse;
    const resolveProfileUser = async (authRequest: Request) => {
      const user = await resolveCurrentUser(authRequest, env, identityAuth);
      return adminAuth && !(user instanceof Response) && user.role !== "ADMIN" ? apiError(403, "无权访问") : user;
    };
    const me = await handleIdentityMeRequest(request, resolveProfileUser);
    if (me) return me;

    const authorizeCoreAdmin = async () => {
      const user = await resolveCurrentUser(request, env, identityAuth);
      return user instanceof Response ? user : user.role === "ADMIN" ? user.id : apiError(403, "无权访问");
    };
    const runtimeResponse = await handleRuntimeSettings(request, env, "core", authorizeCoreAdmin);
    if (runtimeResponse) return runtimeResponse;
    const controlPlaneResponse = await routeControlPlane(request, env, authorizeCoreAdmin);
    if (controlPlaneResponse) return controlPlaneResponse;
    const cursorResponse = await handleCursorThemeRequest(
      request,
      new CursorThemeService(new D1CursorThemeMapper(env.DB)),
      {
        authorizeAdmin: authorizeCoreAdmin,
        resolveOptionalViewer: async () => {
          if (!request.headers.get("authorization")) return null;
          const user = await resolveCurrentUser(request, env, identityAuth);
          if (user instanceof Response) return null;
          return { userId: user.id, effectiveTier: normalizeCursorTier(effectiveIdentityTier(user)) };
        },
        streamPackage: async (packageUrl: string) => {
          const marker = "/api/public/cursor-packages/";
          let storedName = "";
          try {
            const parsed = new URL(packageUrl);
            if (parsed.pathname.startsWith(marker)) storedName = decodeURIComponent(parsed.pathname.slice(marker.length));
          } catch { return apiError(502, "资源下载失败，请稍后重试"); }
          if (!storedName) {
            return Response.redirect(packageUrl, 302);
          }
          if (!env.PLATFORM_INTEGRATION_SERVICE_URL || !env.PLATFORM_INTEGRATION_SERVICE_TOKEN) {
            return apiError(503, "资源下载服务尚未配置");
          }
          const endpoint = new URL(`/internal/v1/cursor-packages/${encodeURIComponent(storedName)}`, env.PLATFORM_INTEGRATION_SERVICE_URL);
          const upstream = await fetchWithServiceBinding(env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
            method: "GET",
            headers: { "x-dinqor-service-token": env.PLATFORM_INTEGRATION_SERVICE_TOKEN },
            redirect: "manual",
            signal: AbortSignal.timeout(300_000),
          });
          if (!upstream.ok) {
            await upstream.body?.cancel();
            return upstream.status === 404 ? apiError(404, "主题资源包不存在") : apiError(502, "资源下载失败，请稍后重试");
          }
          const headers = new Headers();
          for (const name of ["content-type", "content-length", "content-disposition", "x-content-type-options"]) {
            const val = upstream.headers.get(name);
            if (val) headers.set(name, val);
          }
          headers.set("cache-control", "private, no-store");
          return new Response(upstream.body, { status: 200, headers });
        },
      },
    );
    if (cursorResponse) return cursorResponse;
    const quickLinksResponse = await handleQuickLinksRequest(
      request,
      new QuickLinksService(new D1QuickLinksMapper(env.DB)),
      authorizeCoreAdmin,
    );
    if (quickLinksResponse) return quickLinksResponse;
    env = await resolveRuntimeSettings(env, "core");
    const registryResponse = await handleServiceRegistryRequest(request,
      new ServiceRegistryService(new D1ServiceRegistryMapper(env.DB), new HttpServiceHealthMapper(env.SERVICE_REGISTRY_ALLOWED_HOSTS || "", undefined, env.CLUSTER_INTERNAL_SECRET), env.SERVICE_REGISTRY_ALLOWED_HOSTS || ""), authorizeCoreAdmin);
    if (registryResponse) return registryResponse;

    const cloudflareAccountsResponse = await handleCloudflareAccountRequest(request, env, authorizeCoreAdmin);
    if (cloudflareAccountsResponse) return cloudflareAccountsResponse;

    const cloudCredentials = new CloudCredentialService(new HttpPhoneCredentialMapper(env));
    const cloudImport = await handleCloudCredentialImport(request, env, authorizeCoreAdmin, cloudCredentials);
    if (cloudImport) return cloudImport;
    const systemLogs = new SystemLogService(new D1SystemLogMapper(env.DB));
    const clusterTrafficResponse = await handleInternalClusterTrafficRequest(
      request,
      new ClusterTrafficService(new D1ClusterTrafficMapper(env.DB)),
      systemLogs,
    );
    if (clusterTrafficResponse) return clusterTrafficResponse;
    const billingService = new BillingService(new D1BillingMapper(env.DB));
    const identityAccounts = new IdentityAccountService(identityMapper, identityMapper);
    const phoneBindingService = new PhoneBindingService(
      new RedisPhoneBindingMapper(env),
      identityMapper,
    );
    const wechatAccountBinding = new WechatAccountBindingService(identityAccounts);
    const identityProfiles = new IdentityProfileService(identityMapper);
    const identitySessions = new IdentitySessionService(identityMapper);
    const issueIdentity = (user: UserRow) => adminAuth && (user.role !== "ADMIN" || user.status !== 1)
      ? Promise.resolve(apiError(403, "无权访问")) : createTokenResponse(user, env, identitySessions);
    const wechatCredentials = new WechatCredentialService(identityMapper, env.WECHAT_MINIAPP_ENV_VERSION);
    const wechatCodeExchange = new WechatCodeExchangeMapper();
    const wechatLoginService = new WechatLoginService(
      wechatCredentials,
      wechatCodeExchange,
      new RedisWechatPendingLoginMapper(env),
    );
    const paymentIdentity = new WechatPaymentIdentityService(
      identityMapper, wechatCredentials, wechatCodeExchange,
    );
    const paymentEntitlements = new PaymentEntitlementService(new D1PaymentEntitlementMapper(env.DB));
    const qrLoginService = new QrLoginService(new RedisQrLoginMapper(env));
    const wechatLoginQr = new WechatLoginQrMapper(env, wechatCredentials, request.headers.get("x-trace-id") ?? undefined);
    const verificationCodes = new VerificationCodeService(
      new RedisVerificationCodeMapper(env),
      new PlatformIntegrationMailMapper(env),
    );
    if (url.pathname === "/api/profile/task-email") {
      const owner = await resolveProfileUser(request);
      if (owner instanceof Response) return owner;
      return await handleTaskEmail(request, owner,
        new TaskEmailService(new D1TaskEmail(env.DB), verificationCodes, new PlatformIntegrationMailMapper(env)),
        rules => enforceAuthLimits(request, env, rules));
    }
    const notificationDiagnostics = new NotificationDiagnosticService(
      new ContentNotificationBroadcastMapper(env),
    );
    const profileOverview = new ProfileOverviewService(
      new D1ProfileOverviewMapper(env.DB),
      new ContentManagedBlogCountMapper(env),
    );
    const modelProviders = new ModelProviderService(new D1ModelProviderMapper(env.DB));
    const featureModelConfigs = new FeatureModelConfigService(new D1FeatureModelConfigMapper(env.DB));
    const virtualPaySettings = new VirtualPaySettingsService(new D1VirtualPaySettingsMapper(env.DB));
    const recitationMapper = new D1RecitationMapper(env.DB);
    const recitationAudioStorage = new OssRecitationAudioMapper(env);
    const recitation = new RecitationService(recitationMapper, recitationAudioStorage);
    const recitationAudio = new RecitationAudioService(
      recitationMapper,
      recitationAudioStorage,
      env.RECITATION_ENABLED === "true",
      configuredPositiveInteger(env.RECITATION_MAX_AUDIO_BYTES, 20 * 1024 * 1024),
    );
    const asr = new DashScopeRecitationAsrMapper({
      async candidates() {
        const result = await resolveFeatureModelGateway(env, "recitation_asr");
        return result.candidates.filter((candidate) => candidate.apiStyle === "DASHSCOPE_ASR")
          .map(({ providerId, baseUrl, apiKey, model }) => ({ providerId, baseUrl, apiKey, model }));
      },
    });
    const recitationAsrWorker = new RecitationAsrWorkerService(
      recitationMapper, recitationAudioStorage, asr, env.RECITATION_ENABLED === "true",
      configuredPositiveInteger(env.RECITATION_WORKER_BATCH_SIZE, 10),
      configuredPositiveInteger(env.RECITATION_STALE_CLAIM_SECONDS, 120),
    );
    const agentRecitation = new AgentRecitationService(
      recitationMapper,
      new D1AgentRecitationMapper(env.DB),
      recitation,
    );
    const sessionSettings = { ...refreshSettings(env), adminOnly: adminAuth };
    const userAdmin = new UserAdminService(new D1UserAdminMapper(env.DB));
    const operationsResponse = await handleAdminOperationsRequest(request,
      new AdminOperationsService(new D1AdminOperationsMapper(env.DB)),
      authRequest => resolveCurrentUser(authRequest, env, identityAuth));
    if (operationsResponse) {
      if (request.method === 'POST' && operationsResponse.ok) await new AdminPointsNotificationMapper(env.DB,env).flush();
      return operationsResponse;
    }
    const internalAgentRecitation = await handleAgentRecitationRequest(request, agentRecitation);
    if (internalAgentRecitation) return internalAgentRecitation;
    const internalAgentModelConfig = await handleInternalAgentModelConfig(request, env);
    if (internalAgentModelConfig) return internalAgentModelConfig;
    const blogAgentModel = new BlogAgentModelService(
      new CoreBlogAgentModelMapper(new FeatureBlogAgentModelCandidateMapper(env)),
      env.BLOG_AGENT_WEB_SEARCH_ENABLED === "true",
    );
    const blogAgentModelResponse = await handleBlogAgentModelRequest(request, blogAgentModel);
    if (blogAgentModelResponse) return blogAgentModelResponse;
    const internalPayment = await handleInternalPaymentRequest(request, {
      environment: env,
      credentials: wechatCredentials,
      paymentIdentity,
      entitlements: paymentEntitlements,
    });
    if (internalPayment) return internalPayment;
    const internalWechatMiniapp = await handleInternalWechatMiniappRequest(request, wechatLoginQr);
    if (internalWechatMiniapp) return internalWechatMiniapp;
    const qrLogin = await handleQrLoginRequest(request, {
      service: qrLoginService,
      qrImages: wechatLoginQr,
      sessions: identitySessions,
      allowUnboundWechat: env.WECHAT_MINIAPP_PHONE_BIND_REQUIRED !== "true",
      resolveUser: (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
      createTokenResponse: issueIdentity,
      enforceRateLimit: (limitedRequest, namespace, limit) => enforceAuthLimits(
        limitedRequest,
        env,
        [{ namespace, identifier: requestIp(limitedRequest), limit }],
      ),
    });
    if (qrLogin) return qrLogin;
    const paymentHandoff = await handlePaymentHandoffRequest(request, {
      service: new PaymentHandoffService(new RedisPaymentHandoffMapper(env)),
      createQr: (ticket) => wechatLoginQr.createPaymentQr(ticket),
      createScheme: (ticket) => wechatLoginQr.createPaymentScheme(ticket),
      resolveUser: (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
      rateLimit: (limitedRequest) => enforceAuthLimits(limitedRequest, env, [
        { namespace: "payment-qr-ip", identifier: requestIp(limitedRequest), limit: 30 },
      ]),
    });
    if (paymentHandoff) return paymentHandoff;
    const smsPath = new URL(request.url).pathname;
    const resolveSmsService = async (allowDisabledConfig = false) => {
      let smsEnv: CoreEnvironment = env;
      if (env.ALIYUN_PNVS_ENABLED === "true") {
        try {
          smsEnv = await cloudCredentials.resolvePhoneSettings(env);
        } catch (error) {
          if (allowDisabledConfig) {
            smsEnv = { ...env, ALIYUN_PNVS_ENABLED: "false" };
          } else {
            throw error;
          }
        }
      }
      return new SmsLoginService(new D1SmsLoginMapper(env.DB), new AliyunSmsProvider(smsEnv), smsEnv);
    };
    if (smsPath.startsWith("/api/auth/sms/")) {
      let smsService: SmsLoginService;
      try {
        smsService = await resolveSmsService(request.method === "GET" && smsPath === "/api/auth/sms/config");
      } catch (error) {
        return error instanceof SmsLoginError
          ? apiError(error.status, error.message)
          : apiError(503, "短信服务暂不可用，请稍后重试");
      }
      const smsLoginResponse = await handleSmsLoginRequest(request,
        smsService,
        issueIdentity,
        userId => grantRegistrationPoints(env, billingService, userId),
        adminAuth);
      if (smsLoginResponse) return smsLoginResponse;
    }
    const phoneBindingResponse = await handlePhoneBindingRequest(request, {
      phoneBinding: phoneBindingService,
      resolveSmsService: () => resolveSmsService(false),
      passwordPepper: env.AUTH_PASSWORD_PEPPER,
      enforceLimits: (limitedRequest, rules) => enforceAuthLimits(limitedRequest, env, rules),
      createTokenResponse: issueIdentity,
      grantRegistrationPoints: (userId) => grantRegistrationPoints(env, billingService, userId),
    });
    if (phoneBindingResponse) return phoneBindingResponse;
    const identityAccountResponse = await handleIdentityAccountRequest(request, {
      adminOnly: adminAuth,
      accounts: identityAccounts,
      phoneBinding: phoneBindingService,
      verificationCodes,
      passwordPepper: env.AUTH_PASSWORD_PEPPER,
      enforceLimits: (limitedRequest, rules) => enforceAuthLimits(limitedRequest, env, rules),
      resolveUser: (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
      createTokenResponse: issueIdentity,
      grantRegistrationPoints: (userId) => grantRegistrationPoints(env, billingService, userId),
    });
    if (identityAccountResponse) return identityAccountResponse;
    const wechatAuthResponse = await handleWechatAuthRequest(request, {
      environment: env,
      accounts: identityAccounts,
      phoneBinding: phoneBindingService,
      wechatLogin: wechatLoginService,
      accountBinding: wechatAccountBinding,
      verificationCodes,
      enforceLimits: (limitedRequest, rules) => enforceAuthLimits(limitedRequest, env, rules),
      resolveUser: (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
      createTokenResponse: issueIdentity,
      grantRegistrationPoints: (userId) => grantRegistrationPoints(env, billingService, userId),
    });
    if (wechatAuthResponse) return wechatAuthResponse;
    const identityProfile = await handleIdentityProfileRequest(request, identityProfiles, resolveProfileUser);
    if (identityProfile) return identityProfile;
    const profileOverviewResponse = await handleProfileOverviewRequest(
      request, env, identityAuth, profileOverview,
    );
    if (profileOverviewResponse) return profileOverviewResponse;
    const authenticatorResponse = await handleAuthenticatorRequest(
      request,
      new AuthenticatorService(
        new D1AuthenticatorMapper(env.DB),
        new AesAuthenticatorCipher(env.MASTER_ENCRYPTION_KEY, env.AUTHENTICATOR_ENCRYPTION_KEY),
      ),
      (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
    );
    if (authenticatorResponse) return authenticatorResponse;
    const sessionResponse = await handleIdentitySessionRequest(
      request,
      sessionSettings,
      identitySessions,
      async (refreshRequest) => {
        if (!hasRedisCredentials(env)) return null;
        const identity = refreshRequest.headers.get("x-dinqor-client-ip")?.trim() || "unknown";
        const decision = await consumeFixedWindow(env, "refresh", identity, 30, 60);
        if (decision.allowed) return null;
        const retryAfter = Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000));
        const limited = apiError(429, "刷新请求过于频繁，请稍后再试");
        limited.headers.set("retry-after", String(retryAfter));
        return limited;
      },
    );
    if (sessionResponse) return sessionResponse;
    const recitationWorkerResponse = await handleRecitationWorkerRequest(request, recitationAsrWorker);
    if (recitationWorkerResponse) return recitationWorkerResponse;
    const recitationResponse = await handleRecitationRequest(request, env, identityAuth, recitation, recitationAudio);
    if (recitationResponse) return recitationResponse;
    const userAdminResponse = await handleUserAdminRequest(request, env, identityAuth, userAdmin);
    if (userAdminResponse) return userAdminResponse;
    const systemLogResponse = await handleSystemLogAdminRequest(request, env, identityAuth, systemLogs);
    if (systemLogResponse) return systemLogResponse;
    const broadcast = await handleAdminNotificationRequest(
      request,
      notificationDiagnostics,
      (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
    );
    if (broadcast) return broadcast;
    const adminSettings = await handleAdminSettingsRequest(request, {
      ...env,
      resolveUser: (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
    }, modelProviders, featureModelConfigs, wechatCredentials, virtualPaySettings);
    if (adminSettings) return adminSettings;
    const billing = await handleBillingRequest(
      request, env, billingService, (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
    );
    if (billing) return billing;
    const billStudio = await handleBillStudioRequest(
      request, env, (authRequest) => resolveCurrentUser(authRequest, env, identityAuth),
    );
    if (billStudio) return billStudio;
    return null;
  } catch (error) {
    // 这个 catch 覆盖整个请求处理链（含运行时设置解密与计费），降级后只回一句通用文案；
    // 不留痕就无法区分是哪一段炸的。
    console.error("core.request-failed", {
      method: request.method,
      path: new URL(request.url).pathname,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return apiError(503, "身份服务暂不可用");
  }
}

const coreService = createBusinessService<CoreEnvironment>("core", (request, env) => handleCoreRequest(request, env));

export default {
  ...coreService,
  async fetch(
    request: Request,
    env: CoreEnvironment,
    context: { waitUntil(task: Promise<unknown>): void },
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/internal/v1/mcp/notification-email") {
      if (!await verifyServiceRequestToken(request.headers.get("x-dinqor-service-token"), "core", env)) {
        return apiError(401, "Service authentication required");
      }
      const body = await request.json().catch(() => null) as { userId?: unknown; event?: unknown } | null;
      const userId = body?.userId;
      if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) {
        return apiError(400, "Invalid user ID");
      }
      const sessions = new IdentitySessionService(new D1IdentityMapper(env.DB));
      const user = await sessions.findActiveUserById(userId);
      if (!user) return success({ enabled: false, email: null });
      if (body?.event !== "completed" && body?.event !== "failed") return apiError(400, "Invalid task event");
      const service = new TaskEmailService(new D1TaskEmail(env.DB),
        new VerificationCodeService(new RedisVerificationCodeMapper(env), new PlatformIntegrationMailMapper(env)),
        new PlatformIntegrationMailMapper(env));
      return success(await service.recipient(user, body.event));
    }
    if (request.method === "POST" && url.pathname === "/internal/auth/verify-password") {
      const received = request.headers.get("x-dinqor-service-token");
      if (!(await verifyServiceRequestToken(received, "core", env))) {
        return apiError(401, "Service authentication required");
      }
      const body = await request.json().catch(() => null) as Record<string, unknown> | null;
      const userId = Number(body?.userId);
      const password = typeof body?.password === "string" ? body.password : "";
      if (!Number.isSafeInteger(userId) || userId <= 0 || !password) {
        return apiError(400, "请输入登录密码");
      }
      const resolvedEnv = await resolveRuntimeSettings(env, "core");
      const identityMapper = new D1IdentityMapper(resolvedEnv.DB);
      const identityAccounts = new IdentityAccountService(identityMapper, identityMapper);
      const valid = await identityAccounts.verifyActivePassword(
        userId,
        password,
        resolvedEnv.AUTH_PASSWORD_PEPPER ?? "",
      );
      return jsonResponse({ code: 200, message: "success", data: { valid } });
    }
    if (request.method === "POST" && url.pathname === "/internal/core/v1/users/public-profiles") {
      const received = request.headers.get("x-dinqor-service-token");
      if (!(await verifyServiceRequestToken(received, "core", env))) {
        return apiError(401, "Service authentication required");
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return apiError(400, "Invalid request body");
      }
      const payload = body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {};
      const mapPublicProfile = (row: {
        id: number;
        username: string;
        nickname: string | null;
        avatar: string | null;
        role: string | null;
      }) => {
        const isOfficialAdmin = row.role?.toLowerCase() === "admin" || row.username.toLowerCase() === "admin";
        if (isOfficialAdmin) {
          return {
            userId: row.id,
            handle: "lyraora",
            name: "Lyraora",
            avatar: "https://www.lyraora.com/lyraora-logo.svg",
            bio: "Lyraora 官方账号 · 面向创作者与工程团队的多模态 AI Agent 工作台，分享 AI 实践、技术洞察与产品演进。",
            email: "admin@lyraora.com",
            tier: "ULTRA",
            verified: true,
          };
        }
        return {
          userId: row.id,
          handle: row.username,
          name: row.nickname?.trim() || row.username,
          avatar: row.avatar?.trim() || null,
          bio: null,
          email: null,
          tier: null,
          verified: false,
        };
      };

      const rawHandle = typeof payload.handle === "string" ? payload.handle.trim() : "";
      if (rawHandle) {
        const lookup = rawHandle.toLowerCase() === "lyraora" ? "admin" : rawHandle;
        const row = await env.DB.prepare(
          "SELECT id, username, nickname, avatar, role FROM sys_user WHERE lower(username) = lower(?) LIMIT 1",
        ).bind(lookup).first<{ id: number; username: string; nickname: string | null; avatar: string | null; role: string | null }>();
        return jsonResponse({ profiles: row ? [mapPublicProfile(row)] : [] });
      }

      const rawIds = payload.userIds;
      if (!Array.isArray(rawIds)) return apiError(400, "Invalid userIds");
      const ids = [...new Set(rawIds
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 50);
      if (ids.length === 0) return jsonResponse({ profiles: [] });
      const placeholders = ids.map(() => "?").join(", ");
      const rows = await env.DB.prepare(
        `SELECT id, username, nickname, avatar, role FROM sys_user WHERE id IN (${placeholders})`,
      ).bind(...ids).all<{ id: number; username: string; nickname: string | null; avatar: string | null; role: string | null }>();
      return jsonResponse({
        profiles: rows.results.map(mapPublicProfile),
      });
    }
    if (request.method === "GET" && url.pathname === "/internal/admin/diagnostics") {
      const received = request.headers.get("x-dinqor-service-token");
      if (!(await verifyServiceRequestToken(received, "core", env))) {
        return apiError(401, "Service authentication required");
      }
      const resolvedEnv = await resolveRuntimeSettings(env, "core");
      const [baseRes, redis] = await Promise.all([
        serviceDiagnosticsResponse("core", resolvedEnv),
        probeRedisHealth(resolvedEnv),
      ]);
      const payload = await baseRes.json().catch(() => null);
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        return jsonResponse({ ...(payload as Record<string, unknown>), redis }, baseRes.status);
      }
      return baseRes;
    }
    const ossSmokeTest = await handleOssSmokeTestRequest(request, env);
    if (ossSmokeTest) return ossSmokeTest;
    return coreService.fetch(request, env, context);
  },
  async scheduled(
    _controller: unknown,
    env: CoreEnvironment,
    context?: { waitUntil(task: Promise<unknown>): void },
  ): Promise<void> {
    if (env.CONFIG_CENTER_MODE === "seed") {
      const transfer = seedConfigCenter(env).catch(() => console.warn("core.control-plane.transfer-failed"));
      if (context) context.waitUntil(transfer);
      else await transfer;
    }
    env = await resolveRuntimeSettings(env, "core");
    const sessions = new IdentitySessionService(new D1IdentityMapper(env.DB));
    const recitationRepository = new D1RecitationMapper(env.DB);
    const storage = new OssRecitationAudioMapper(env);
    const asr = new DashScopeRecitationAsrMapper({
      async candidates() {
        const result = await resolveFeatureModelGateway(env, "recitation_asr");
        return result.candidates.filter((candidate) => candidate.apiStyle === "DASHSCOPE_ASR")
          .map(({ providerId, baseUrl, apiKey, model }) => ({ providerId, baseUrl, apiKey, model }));
      },
    });
    const worker = new RecitationAsrWorkerService(
      recitationRepository, storage, asr, env.RECITATION_ENABLED === "true",
      configuredPositiveInteger(env.RECITATION_WORKER_BATCH_SIZE, 10),
      configuredPositiveInteger(env.RECITATION_STALE_CLAIM_SECONDS, 120),
    );
    const now = Date.now();
    const schedule = new Date((_controller as {scheduledTime?:number})?.scheduledTime ?? now);
    const work = Promise.all([
      schedule.getUTCHours()===19 && schedule.getUTCMinutes()===0 ? new PriceSync(env.DB).run().catch(()=>console.warn("pricing.sync.failed")) : Promise.resolve(),
      env.SERVICE_REGISTRY_ALLOWED_HOSTS?.trim()
        ? new ServiceRegistryService(new D1ServiceRegistryMapper(env.DB), new HttpServiceHealthMapper(env.SERVICE_REGISTRY_ALLOWED_HOSTS, undefined, env.CLUSTER_INTERNAL_SECRET), env.SERVICE_REGISTRY_ALLOWED_HOSTS).run()
        : Promise.resolve(),
      sessions.cleanupExpiredRevocations(now),
      sessions.cleanupRefreshData(now),
      worker.process(),
      new AdminPointsNotificationMapper(env.DB,env).flush(),
    ]);
    if (context) context.waitUntil(work);
    else await work;
  },
};
