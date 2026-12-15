import { maskSecret } from "@dinqor/worker-runtime";
import { resolvePlatformPublicOrigin } from "./public-origin.js";
import type {
  GitHubWorkflowDispatcher,
  MiniprogramReleaseAction,
  MiniprogramReleaseRepository,
  TrialQrcodeGenerator,
} from "../interfaces/miniprogram-release-repository.js";
import { GitHubDispatchError } from "../mappers/github-actions-dispatch-mapper.js";

export class MiniprogramReleaseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface MiniprogramReleaseEnvironment {
  PLATFORM_CREDENTIAL_ENCRYPTION_KEY?: string;
  PLATFORM_PUBLIC_BASE_URL?: string;
}

const DEFAULT_APPID = "wx63b2e6732ff75cc8";
const DEFAULT_REPO = "DsirNG/xander-lab-miniprogram";
const DEFAULT_WORKFLOW = "miniprogram-release.yml";
const DEFAULT_BRANCH = "master";
const DEFAULT_ROBOT = 1;
const JOB_TOKEN_TTL_MS = 25 * 60_000;
const PREVIEW_QRCODE_TTL_MS = 25 * 60_000;
const MAX_QRCODE_DATA_URL_LENGTH = 260_000;

const PRIVATE_KEY_AAD = "miniprogram-release:private-key:v1";
const GITHUB_TOKEN_AAD = "miniprogram-release:github-token:v1";

const encodeBase64 = (value: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < value.length; i++) binary += String.fromCharCode(value[i]);
  return btoa(binary);
};
const decodeBase64 = (value: string) =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

function isValidBranch(branch: string): boolean {
  return (
    /^[a-zA-Z0-9._/-]{1,120}$/.test(branch) &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.includes("..") &&
    !branch.includes("//")
  );
}

function normalizeCallbackBaseUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    const local =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !local) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function validateQrcodeValue(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.startsWith("data:image/")) {
    if (
      value.length > MAX_QRCODE_DATA_URL_LENGTH ||
      !/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value)
    ) {
      throw new MiniprogramReleaseError(400, "二维码图片格式无效或体积过大");
    }
    return value;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || value.length > 1000) {
      throw new MiniprogramReleaseError(400, "二维码图片格式无效或体积过大");
    }
    return parsed.toString();
  } catch {
    throw new MiniprogramReleaseError(400, "二维码图片格式无效或体积过大");
  }
}

function validateGitHubRunUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return null;
    return parsed.toString().slice(0, 500);
  } catch {
    return null;
  }
}

export class MiniprogramReleaseService {
  constructor(
    private readonly repository: MiniprogramReleaseRepository,
    private readonly dispatcher: GitHubWorkflowDispatcher,
    private readonly env: MiniprogramReleaseEnvironment,
    private readonly trialQrcodeGenerator?: TrialQrcodeGenerator,
  ) {}

  private keyBytes(): Uint8Array | null {
    try {
      const bytes = decodeBase64(this.env.PLATFORM_CREDENTIAL_ENCRYPTION_KEY ?? "");
      return bytes.length === 32 ? bytes : null;
    } catch {
      return null;
    }
  }

  private async cryptoKey() {
    const bytes = this.keyBytes();
    if (!bytes) {
      throw new MiniprogramReleaseError(503, "小程序发布凭据加密密钥未正确配置");
    }
    return crypto.subtle.importKey(
      "raw",
      bytes.buffer as ArrayBuffer,
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
  }

  private async encrypt(value: string, aad: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
      await this.cryptoKey(),
      new TextEncoder().encode(value),
    );
    return `v1.${encodeBase64(iv)}.${encodeBase64(new Uint8Array(cipher))}`;
  }

  private async decrypt(value: string, aad: string): Promise<string> {
    try {
      const [version, iv, cipher, extra] = value.split(".");
      if (version !== "v1" || !iv || !cipher || extra) throw new Error();
      return new TextDecoder().decode(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: decodeBase64(iv).buffer as ArrayBuffer,
            additionalData: new TextEncoder().encode(aad),
          },
          await this.cryptoKey(),
          decodeBase64(cipher).buffer as ArrayBuffer,
        ),
      );
    } catch {
      throw new MiniprogramReleaseError(503, "小程序发布凭据无法读取，请重新保存密钥");
    }
  }

  async getSettings() {
    const row = await this.repository.findSettings();
    let rawPrivateKey: string | null = null;
    let rawGithubToken: string | null = null;
    if (row?.encryptedPrivateKey) {
      try {
        rawPrivateKey = await this.decrypt(row.encryptedPrivateKey, PRIVATE_KEY_AAD);
      } catch {
        rawPrivateKey = null;
      }
    }
    if (row?.encryptedGithubToken) {
      try {
        rawGithubToken = await this.decrypt(row.encryptedGithubToken, GITHUB_TOKEN_AAD);
      } catch {
        rawGithubToken = null;
      }
    }
    return {
      appid: row?.appid ?? DEFAULT_APPID,
      githubRepo: row?.githubRepo ?? DEFAULT_REPO,
      githubWorkflow: row?.githubWorkflow ?? DEFAULT_WORKFLOW,
      defaultBranch: row?.defaultBranch ?? DEFAULT_BRANCH,
      defaultRobot: row?.defaultRobot ?? DEFAULT_ROBOT,
      callbackBaseUrl: row?.callbackBaseUrl ?? "",
      experienceQrcodeDataUrl: row?.experienceQrcodeDataUrl ?? "",
      privateKeyConfigured: Boolean(row?.encryptedPrivateKey),
      privateKeyHint: maskSecret(rawPrivateKey),
      githubTokenConfigured: Boolean(row?.encryptedGithubToken),
      githubTokenHint: maskSecret(rawGithubToken),
      encryptionReady: Boolean(this.keyBytes()),
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  }

  async saveSettings(input: Record<string, unknown>, adminId: number) {
    const appid = typeof input.appid === "string" ? input.appid.trim() : "";
    const githubRepo = typeof input.githubRepo === "string" ? input.githubRepo.trim() : "";
    const githubWorkflow =
      typeof input.githubWorkflow === "string" ? input.githubWorkflow.trim() : "";
    const defaultBranch =
      typeof input.defaultBranch === "string" ? input.defaultBranch.trim() : "";
    const defaultRobot = Number(input.defaultRobot ?? DEFAULT_ROBOT);
    const callbackRaw =
      typeof input.callbackBaseUrl === "string" ? input.callbackBaseUrl.trim() : "";

    if (
      !/^wx[a-zA-Z0-9]{10,32}$/.test(appid) ||
      !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(githubRepo) ||
      !/^[a-zA-Z0-9_.-]+\.ya?ml$/.test(githubWorkflow) ||
      !isValidBranch(defaultBranch) ||
      !Number.isInteger(defaultRobot) ||
      defaultRobot < 1 ||
      defaultRobot > 30 ||
      (input.privateKey !== undefined && typeof input.privateKey !== "string") ||
      (input.clearPrivateKey !== undefined && typeof input.clearPrivateKey !== "boolean") ||
      (input.githubToken !== undefined && typeof input.githubToken !== "string") ||
      (input.clearGithubToken !== undefined && typeof input.clearGithubToken !== "boolean") ||
      (input.generateExperienceQrcode !== undefined &&
        typeof input.generateExperienceQrcode !== "boolean") ||
      (input.experienceQrcodeDataUrl !== undefined &&
        input.experienceQrcodeDataUrl !== null &&
        typeof input.experienceQrcodeDataUrl !== "string")
    ) {
      throw new MiniprogramReleaseError(400, "小程序发布配置参数不合法");
    }

    const callbackBaseUrl = callbackRaw ? normalizeCallbackBaseUrl(callbackRaw) : "";
    if (callbackRaw && !callbackBaseUrl) {
      throw new MiniprogramReleaseError(400, "回调 API 地址必须是有效的 HTTPS 地址");
    }

    const privateKey = typeof input.privateKey === "string" ? input.privateKey.trim() : "";
    const githubToken = typeof input.githubToken === "string" ? input.githubToken.trim() : "";
    if (privateKey && (privateKey.length > 8192 || input.clearPrivateKey)) {
      throw new MiniprogramReleaseError(400, "小程序上传私钥格式不正确");
    }
    if (privateKey && !privateKey.includes("PRIVATE KEY")) {
      throw new MiniprogramReleaseError(400, "小程序上传私钥格式不正确");
    }
    if (
      githubToken &&
      (githubToken.length > 500 ||
        /\s|[\u0000-\u001f\u007f]/.test(githubToken) ||
        input.clearGithubToken)
    ) {
      throw new MiniprogramReleaseError(400, "GitHub Token 格式不正确");
    }

    const stored = await this.repository.findSettings();
    let encryptedPrivateKey = stored?.encryptedPrivateKey ?? null;
    if (input.clearPrivateKey) encryptedPrivateKey = null;
    else if (privateKey) encryptedPrivateKey = await this.encrypt(privateKey, PRIVATE_KEY_AAD);

    let encryptedGithubToken = stored?.encryptedGithubToken ?? null;
    if (input.clearGithubToken) encryptedGithubToken = null;
    else if (githubToken) encryptedGithubToken = await this.encrypt(githubToken, GITHUB_TOKEN_AAD);

    let experienceQrcodeDataUrl: string | null;
    if (input.generateExperienceQrcode === true) {
      if (!this.trialQrcodeGenerator) {
        throw new MiniprogramReleaseError(503, "体验版小程序码自动生成服务未配置");
      }
      experienceQrcodeDataUrl = validateQrcodeValue(
        await this.trialQrcodeGenerator.generateTrialQrcode("pages/main/index"),
      );
    } else if (input.experienceQrcodeDataUrl === undefined) {
      experienceQrcodeDataUrl = stored?.experienceQrcodeDataUrl ?? null;
    } else if (input.experienceQrcodeDataUrl === null) {
      experienceQrcodeDataUrl = null;
    } else {
      experienceQrcodeDataUrl = validateQrcodeValue(input.experienceQrcodeDataUrl);
    }

    await this.repository.saveSettings({
      appid,
      githubRepo,
      githubWorkflow,
      defaultBranch,
      defaultRobot,
      callbackBaseUrl: callbackBaseUrl ?? "",
      experienceQrcodeDataUrl,
      encryptedPrivateKey,
      encryptedGithubToken,
      updatedBy: adminId,
      updatedAt: new Date().toISOString(),
    });
    return this.getSettings();
  }

  async listJobs(page = 1, size = 10) {
    const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
    const safeSize = Number.isInteger(size) && size >= 1 && size <= 50 ? size : 10;
    return this.repository.listJobs(safeSize, (safePage - 1) * safeSize);
  }

  async triggerJob(input: Record<string, unknown>, adminId: number, requestOrigin?: string) {
    const action = input.action;
    if (action !== "preview" && action !== "upload") {
      throw new MiniprogramReleaseError(400, "小程序发布操作类型不合法");
    }
    const settings = await this.repository.findSettings();
    if (!settings?.encryptedPrivateKey) {
      throw new MiniprogramReleaseError(400, "请先配置并保存微信小程序上传私钥");
    }
    if (!settings.encryptedGithubToken) {
      throw new MiniprogramReleaseError(400, "请先配置并保存 GitHub Token");
    }
    const callbackBaseUrl =
      settings.callbackBaseUrl ||
      normalizeCallbackBaseUrl(resolvePlatformPublicOrigin(this.env, requestOrigin)) ||
      "";
    if (!callbackBaseUrl) {
      throw new MiniprogramReleaseError(400, "请先配置有效的回调 API 地址");
    }

    const branch =
      typeof input.branch === "string" && input.branch.trim()
        ? input.branch.trim()
        : settings.defaultBranch;
    if (!isValidBranch(branch)) {
      throw new MiniprogramReleaseError(400, "构建分支名称不合法");
    }
    const robot = input.robot === undefined ? settings.defaultRobot : Number(input.robot);
    if (!Number.isInteger(robot) || robot < 1 || robot > 30) {
      throw new MiniprogramReleaseError(400, "CI 机器人编号须为 1 到 30");
    }
    const version =
      action === "upload"
        ? typeof input.version === "string"
          ? input.version.trim()
          : ""
        : null;
    if (
      action === "upload" &&
      (!version || version.length > 32 || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
    ) {
      throw new MiniprogramReleaseError(400, "上传体验版需要有效版本号，例如 1.0.1");
    }
    const description =
      typeof input.description === "string" && input.description.trim()
        ? input.description.trim().slice(0, 120)
        : action === "preview"
          ? "DinQorAI 管理端真机预览"
          : `DinQorAI 体验版 v${version}`;

    const githubToken = await this.decrypt(settings.encryptedGithubToken, GITHUB_TOKEN_AAD);
    // Verify private key decrypts before creating a job or dispatching GitHub Actions.
    await this.decrypt(settings.encryptedPrivateKey, PRIVATE_KEY_AAD);

    const jobId = crypto.randomUUID();
    const rawToken = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const claimTokenHash = await sha256Hex(rawToken);
    const now = new Date();
    const createdAt = now.toISOString();
    const tokenExpiresAt = new Date(now.getTime() + JOB_TOKEN_TTL_MS).toISOString();

    await this.repository.createJob({
      id: jobId,
      action: action as MiniprogramReleaseAction,
      branch,
      version,
      description,
      robot,
      claimTokenHash,
      tokenExpiresAt,
      createdBy: adminId,
      createdAt,
    });

    try {
      await this.dispatcher.dispatch({
        repo: settings.githubRepo,
        workflow: settings.githubWorkflow,
        ref: branch,
        token: githubToken,
        inputs: {
          job_id: jobId,
          action,
          version: version ?? "",
          desc: description,
          robot: String(robot),
          callback_base_url: callbackBaseUrl,
          claim_token: rawToken,
        },
      });
    } catch (error) {
      const message =
        error instanceof GitHubDispatchError
          ? error.message
          : "触发 GitHub Actions 失败，请稍后重试";
      await this.repository.markDispatchFailed(jobId, message, new Date().toISOString());
      throw new MiniprogramReleaseError(
        error instanceof GitHubDispatchError ? error.status : 502,
        message,
      );
    }

    return this.repository.findJob(jobId);
  }

  async claimJob(jobId: string, bearerToken: string, input: Record<string, unknown>) {
    if (!jobId || !bearerToken) {
      throw new MiniprogramReleaseError(401, "发布任务令牌无效或已过期");
    }
    const tokenHash = await sha256Hex(bearerToken);
    const now = new Date().toISOString();
    const githubRunId =
      typeof input.githubRunId === "string" && /^\d{1,30}$/.test(input.githubRunId.trim())
        ? input.githubRunId.trim()
        : null;
    const githubRunUrl = validateGitHubRunUrl(input.githubRunUrl);

    const job = await this.repository.claimJob(jobId, tokenHash, now, githubRunId, githubRunUrl);
    if (!job) {
      throw new MiniprogramReleaseError(401, "发布任务令牌无效、已使用或已过期");
    }
    const settings = await this.repository.findSettings();
    if (!settings?.encryptedPrivateKey) {
      throw new MiniprogramReleaseError(503, "微信小程序上传私钥未配置");
    }
    const privateKey = await this.decrypt(settings.encryptedPrivateKey, PRIVATE_KEY_AAD);
    return {
      jobId: job.id,
      appid: settings.appid,
      privateKey,
      action: job.action,
      version: job.version,
      description: job.description,
      robot: job.robot,
    };
  }

  async completeJob(jobId: string, bearerToken: string, input: Record<string, unknown>) {
    if (!jobId || !bearerToken) {
      throw new MiniprogramReleaseError(401, "发布任务令牌无效或已过期");
    }
    const status = input.status;
    if (status !== "SUCCEEDED" && status !== "FAILED") {
      throw new MiniprogramReleaseError(400, "发布任务结果状态不合法");
    }
    const qrcodeDataUrl =
      typeof input.qrcodeDataUrl === "string" && input.qrcodeDataUrl.trim()
        ? validateQrcodeValue(input.qrcodeDataUrl)
        : null;
    const summary =
      typeof input.summary === "string" && input.summary.trim()
        ? input.summary.trim().slice(0, 500)
        : null;
    const githubRunId =
      typeof input.githubRunId === "string" && /^\d{1,30}$/.test(input.githubRunId.trim())
        ? input.githubRunId.trim()
        : null;
    const githubRunUrl = validateGitHubRunUrl(input.githubRunUrl);
    const now = new Date();
    const tokenHash = await sha256Hex(bearerToken);
    const updated = await this.repository.completeJob({
      id: jobId,
      claimTokenHash: tokenHash,
      now: now.toISOString(),
      status,
      qrcodeDataUrl,
      qrcodeExpiresAt: qrcodeDataUrl
        ? new Date(now.getTime() + PREVIEW_QRCODE_TTL_MS).toISOString()
        : null,
      summary,
      githubRunId,
      githubRunUrl,
    });
    if (!updated) {
      throw new MiniprogramReleaseError(401, "发布任务令牌无效或任务已结束");
    }
    if (status === "SUCCEEDED" && this.trialQrcodeGenerator) {
      try {
        const [job, storedSettings] = await Promise.all([
          this.repository.findJob(jobId),
          this.repository.findSettings(),
        ]);
        if (
          job?.action === "upload" &&
          storedSettings &&
          !storedSettings.experienceQrcodeDataUrl
        ) {
          const generated = validateQrcodeValue(
            await this.trialQrcodeGenerator.generateTrialQrcode("pages/main/index"),
          );
          if (generated) {
            await this.repository.saveGeneratedExperienceQrcodeIfEmpty(
              generated,
              now.toISOString(),
            );
          }
        }
      } catch {
        // Best-effort backfill; never fail an already completed upload callback.
      }
    }
    return { jobId, status };
  }
}
