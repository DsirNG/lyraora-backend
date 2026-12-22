import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import { resolvePlatformPublicOrigin } from "./public-origin.js";
import {
  WechatMpProviderError,
  type PictureDraft,
  type PictureLedger,
  type PictureReceipt,
  type WechatMpAccountType,
  type WechatMpAiReplyPort,
  type WechatMpArticleInput,
  type WechatMpDeveloperCredential,
  type WechatMpIntegrationMode,
  type WechatMpPort,
  type WechatMpPublishAction,
  type WechatMpPublicationResult,
  type WechatMpWebhookBindingRepository,
} from "../interfaces/wechat-mp-port.js";
import type { PlatformArticlePage } from "../interfaces/platform-article-page.js";
import { PlatformCredentialError, type PlatformCredentialService } from "./platform-credential-service.js";

const encoder = new TextEncoder();

function maskHint(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return "••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function verifyWechatSignature(
  signature: string | null,
  timestamp: string | null,
  nonce: string | null,
  token: string,
): Promise<boolean> {
  if (!signature || !/^[\da-fA-F]{40}$/.test(signature) || !timestamp || !nonce
    || timestamp.length > 32 || nonce.length > 64) {
    return false;
  }
  const joined = [token, timestamp, nonce].sort().join("");
  const digest = await crypto.subtle.digest("SHA-1", encoder.encode(joined));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return constantTimeEqual(hex, signature.toLowerCase());
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`));
  if (!match) return null;
  return (match[1] ?? match[2] ?? "").trim();
}

function escapeCdata(value: string): string {
  return value.replaceAll("]]>", "]]]]><![CDATA[>");
}

export interface SaveWechatMpConfigInput {
  appId: string;
  appSecret?: string;
  accountNickname?: string | null;
  accountType?: string;
  integrationMode?: string;
  publishAction?: string;
  callbackToken?: string;
  encodingAesKey?: string;
  clearEncodingAesKey?: boolean;
  autoReplyText?: string | null;
  aiReplyEnabled?: boolean;
  aiReplyPrompt?: string | null;
  verify?: boolean;
}

export class WechatMpService {
  constructor(
    private readonly credentials: PlatformCredentialService,
    private readonly wechatPort: WechatMpPort,
    private readonly webhooks: WechatMpWebhookBindingRepository,
    private readonly env: PlatformEnvironment,
    private readonly aiReplyPort?: WechatMpAiReplyPort,
  ) {}

  async getConfig(userId: number, requestOrigin: string) {
    const statusView = await this.credentials.status(userId, "wechat_mp");
    const saved = await this.readAnySavedCredential(userId);
    const dev = saved && saved.credential.authMode === "developer_api"
      ? saved.credential as unknown as WechatMpDeveloperCredential
      : null;
    const egressIp = this.env.WECHAT_MP_EGRESS_IP?.trim() || null;
    const webhookBase = this.resolveWebhookBase(requestOrigin);

    if (!dev) {
      const binding = this.webhooks.findByUser ? await this.webhooks.findByUser(userId) : null;
      const rememberedCandidate = binding?.appId || statusView.profile?.username || statusView.accountName || "";
      const rememberedAppId = /^wx[0-9a-fA-F]{16}$/.test(rememberedCandidate)
        ? rememberedCandidate
        : "";
      return {
        configured: false,
        status: statusView.status,
        authMode: saved ? "browser_extension" : (rememberedAppId ? "developer_api" : null),
        appId: rememberedAppId,
        secretConfigured: false,
        secretHint: null,
        accountNickname: statusView.profile?.nickname ?? "",
        accountType: "personal" as WechatMpAccountType,
        integrationMode: "publish_only" as WechatMpIntegrationMode,
        publishAction: "draft" as WechatMpPublishAction,
        callbackTokenConfigured: false,
        callbackTokenHint: null,
        encodingAesKeyConfigured: false,
        autoReplyText: "",
        aiReplyEnabled: false,
        aiReplyPrompt: "",
        callbackUrl: null,
        egressIp,
        authorizedAt: statusView.authorizedAt,
        verifiedAt: statusView.profile?.verifiedAt ?? null,
      };
    }

    const accountType: WechatMpAccountType = dev.accountType === "verified" ? "verified" : "personal";
    const integrationMode: WechatMpIntegrationMode = dev.integrationMode === "publish_and_reply"
      ? "publish_and_reply" : "publish_only";
    const publishAction: WechatMpPublishAction = accountType === "verified" && dev.publishAction === "freepublish"
      ? "freepublish" : "draft";

    return {
      configured: true,
      status: statusView.status,
      authMode: "developer_api" as const,
      appId: dev.appId,
      secretConfigured: Boolean(dev.appSecret),
      secretHint: maskHint(dev.appSecret),
      accountNickname: dev.accountNickname ?? statusView.profile?.nickname ?? "",
      accountType,
      integrationMode,
      publishAction,
      callbackTokenConfigured: Boolean(dev.callbackToken),
      callbackTokenHint: maskHint(dev.callbackToken),
      encodingAesKeyConfigured: Boolean(dev.encodingAesKey),
      autoReplyText: dev.autoReplyText ?? "",
      aiReplyEnabled: dev.aiReplyEnabled === "true",
      aiReplyPrompt: dev.aiReplyPrompt ?? "",
      callbackUrl: `${webhookBase}/api/wechat-mp/webhook/${encodeURIComponent(dev.appId)}`,
      egressIp,
      authorizedAt: statusView.authorizedAt,
      verifiedAt: statusView.profile?.verifiedAt ?? null,
    };
  }

  async saveConfig(userId: number, input: SaveWechatMpConfigInput, requestOrigin: string) {
    const appId = typeof input.appId === "string" ? input.appId.trim() : "";
    if (!/^wx[0-9a-fA-F]{16}$/.test(appId)) {
      throw new PlatformCredentialError(400, "微信公众号 AppID 格式不正确（应为 wx 开头 18 位字符）");
    }

    const previous = await this.readAnySavedCredential(userId);
    const previousDev = previous && previous.credential.authMode === "developer_api"
      ? previous.credential as unknown as WechatMpDeveloperCredential
      : null;
    const sameAppId = previousDev?.appId === appId;

    const rawSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
    const appSecret = rawSecret || (sameAppId ? previousDev?.appSecret ?? "" : "");
    if (!appSecret) {
      throw new PlatformCredentialError(400, "请填写微信公众号 AppSecret");
    }
    if (!/^[A-Za-z0-9]{16,64}$/.test(appSecret)) {
      throw new PlatformCredentialError(400, "微信公众号 AppSecret 格式不正确");
    }

    const accountType: WechatMpAccountType = input.accountType === "verified" ? "verified" : "personal";
    if (input.accountType !== undefined && input.accountType !== "personal" && input.accountType !== "verified") {
      throw new PlatformCredentialError(400, "公众号主体类型参数无效");
    }

    const integrationMode: WechatMpIntegrationMode = input.integrationMode === "publish_and_reply"
      ? "publish_and_reply" : "publish_only";
    if (input.integrationMode !== undefined
      && input.integrationMode !== "publish_only"
      && input.integrationMode !== "publish_and_reply") {
      throw new PlatformCredentialError(400, "公众号工作模式参数无效");
    }

    if (input.publishAction !== undefined && input.publishAction !== "draft" && input.publishAction !== "freepublish") {
      throw new PlatformCredentialError(400, "公众号默认发布动作参数无效");
    }
    // Personal Official Accounts do not have freepublish permission; coerce to draft.
    const publishAction: WechatMpPublishAction = accountType === "verified" && input.publishAction === "freepublish"
      ? "freepublish" : "draft";

    const nicknameRaw = typeof input.accountNickname === "string" ? input.accountNickname.trim() : "";
    if (nicknameRaw.length > 100) {
      throw new PlatformCredentialError(400, "公众号名称长度不能超过 100 个字符");
    }
    const displayNickname = nicknameRaw || appId;

    const rawCallbackToken = typeof input.callbackToken === "string" ? input.callbackToken.trim() : "";
    const callbackToken = rawCallbackToken || previousDev?.callbackToken || "";
    if (integrationMode === "publish_and_reply") {
      if (!callbackToken) {
        throw new PlatformCredentialError(400, "开启消息自动回复模式时必须填写微信回调 Token");
      }
      if (!/^[A-Za-z0-9]{3,32}$/.test(callbackToken)) {
        throw new PlatformCredentialError(400, "微信回调 Token 须为 3 到 32 位英文或数字");
      }
    } else if (rawCallbackToken && !/^[A-Za-z0-9]{3,32}$/.test(rawCallbackToken)) {
      throw new PlatformCredentialError(400, "微信回调 Token 须为 3 到 32 位英文或数字");
    }

    const rawAesKey = typeof input.encodingAesKey === "string" ? input.encodingAesKey.trim() : "";
    const encodingAesKey = input.clearEncodingAesKey
      ? ""
      : (rawAesKey || previousDev?.encodingAesKey || "");
    if (encodingAesKey && !/^[A-Za-z0-9]{43}$/.test(encodingAesKey)) {
      throw new PlatformCredentialError(400, "EncodingAESKey 须为 43 位英文或数字");
    }

    const autoReplyText = typeof input.autoReplyText === "string" ? input.autoReplyText.trim() : (previousDev?.autoReplyText ?? "");
    if (autoReplyText.length > 600) {
      throw new PlatformCredentialError(400, "自动回复文案长度不能超过 600 个字符");
    }

    const aiReplyEnabled = typeof input.aiReplyEnabled === "boolean"
      ? input.aiReplyEnabled
      : previousDev?.aiReplyEnabled === "true";
    const aiReplyPrompt = input.aiReplyPrompt !== undefined
      ? (typeof input.aiReplyPrompt === "string" ? input.aiReplyPrompt.trim() : "")
      : (previousDev?.aiReplyPrompt ?? "");
    if (aiReplyPrompt.length > 1000) {
      throw new PlatformCredentialError(400, "AI 回复提示词长度不能超过 1000 个字符");
    }

    await this.webhooks.save({ appId, userId, integrationMode });

    const payload: Record<string, string> = {
      authMode: "developer_api",
      appId,
      appSecret,
      accountType,
      integrationMode,
      publishAction,
      aiReplyEnabled: aiReplyEnabled ? "true" : "false",
      ...(nicknameRaw ? { accountNickname: nicknameRaw } : {}),
      ...(callbackToken ? { callbackToken } : {}),
      ...(encodingAesKey ? { encodingAesKey } : {}),
      ...(autoReplyText ? { autoReplyText } : {}),
      ...(aiReplyPrompt ? { aiReplyPrompt } : {}),
    };

    const existingStatus = await this.credentials.status(userId, "wechat_mp");
    await this.credentials.save(userId, "wechat_mp", payload, displayNickname, {
      username: appId,
      nickname: displayNickname,
      avatarUrl: existingStatus.profile?.avatarUrl ?? null,
    });

    if (input.verify) {
      await this.verifyDeveloperCredential(userId);
    }

    return this.getConfig(userId, requestOrigin);
  }

  async verifyDeveloperCredential(userId: number) {
    const statusView = await this.credentials.status(userId, "wechat_mp");
    if (statusView.status !== "AUTHORIZED") return null;
    const saved = await this.credentials.requireForVerification(userId, "wechat_mp");
    if (saved.credential.authMode !== "developer_api") return null;
    try {
      await this.wechatPort.verifyAccessToken(saved.credential.appId ?? "", saved.credential.appSecret ?? "");
      const verifiedAt = new Date().toISOString();
      const profile = {
        username: saved.credential.appId ?? null,
        nickname: saved.credential.accountNickname || saved.credential.appId || "微信公众号",
        avatarUrl: statusView.profile?.avatarUrl ?? null,
      };
      await this.credentials.saveAccountProfile(userId, "wechat_mp", saved.reference, profile, verifiedAt);
      return { ...profile, verifiedAt, authorizedAt: saved.authorizedAt };
    } catch (error) {
      if (error instanceof WechatMpProviderError) {
        if (error.sessionExpired) await this.credentials.markExpired(userId, "wechat_mp");
        throw new PlatformCredentialError(error.status, error.message);
      }
      throw error;
    }
  }

  async pictureTarget(userId: number) {
    const saved = await this.credentials.require(userId, "wechat_mp");
    if (saved.authMode !== "developer_api" || !saved.appId || !saved.appSecret)
      throw new PlatformCredentialError(409, "请先连接微信公众号开发者账号");
    return { appId: saved.appId, nickname: saved.accountNickname || saved.appId };
  }

  async syncPicture(input: PictureDraft, ledger: PictureLedger) {
    const saved = await this.credentials.require(input.userId, "wechat_mp");
    if (saved.authMode !== "developer_api" || !saved.appSecret || saved.appId !== input.appId)
      throw new PlatformCredentialError(409, "公众号绑定已变更，请重新确认目标账号");
    const prior = await ledger.claim(input);
    let receipt = prior.claimed ? undefined : prior.receipt;
    if (prior.claimed) {
      try {
        receipt = await this.wechatPort.createPictureDraft(input, saved.appSecret);
      } catch (error) {
        if (!(error instanceof WechatMpProviderError)) throw error;
        if (!error.outcomeUnknown) await ledger.finish(input, null);
        if (error.sessionExpired) await this.credentials.markExpired(input.userId, "wechat_mp");
        throw new PlatformCredentialError(error.status, error.message, error.outcomeUnknown);
      }
      // Store the remote ID before reading it back: a failed verification must never repeat draft/add.
      await ledger.finish(input, receipt);
    }
    if (!receipt) throw new PlatformCredentialError(409, "该预览已提交，请先核对原公众号草稿箱，未重复投递", true);
    return this.verifyReceipt(input, saved.appSecret, receipt);
  }

  async verifyHistoricalPicture(input: PictureDraft, receipt: PictureReceipt) {
    const saved = await this.credentials.require(input.userId, "wechat_mp");
    if (saved.authMode !== "developer_api" || !saved.appSecret || saved.appId !== input.appId)
      throw new PlatformCredentialError(409, "公众号绑定已变更，请重新确认目标账号");
    return this.verifyReceipt(input, saved.appSecret, receipt);
  }

  private async verifyReceipt(input: PictureDraft, secret: string, receipt: PictureReceipt) {
    const verified = await this.wechatPort.verifyPictureDraft(input, secret, receipt).catch(() => {
      console.warn("wechat_mp.picture_readback_failed", {previewId:input.previewId});
      return false;
    });
    if (!verified) throw new PlatformCredentialError(409, "微信已返回草稿编号，但贴图内容未核实，请检查草稿箱；再次同步只会重新核对");
    return receipt.externalId;
  }

  async publish(input: WechatMpArticleInput): Promise<WechatMpPublicationResult> {
    const saved = await this.credentials.require(input.userId, "wechat_mp");
    if (saved.authMode !== "developer_api" || !saved.appId || !saved.appSecret) {
      throw new PlatformCredentialError(409, "请先在发布平台连接中配置微信公众号 AppID 与 AppSecret");
    }
    const accountType: WechatMpAccountType = saved.accountType === "verified" ? "verified" : "personal";
    let publishAction: WechatMpPublishAction =
      accountType === "verified" && saved.publishAction === "freepublish" ? "freepublish" : "draft";
    if (input.delivery === "draft") {
      publishAction = "draft";
    } else if (input.delivery === "published") {
      // 群发接口只对已认证账号开放，未认证账号无法直接发布。
      if (accountType !== "verified") {
        throw new PlatformCredentialError(409, "当前公众号未认证，只能存草稿箱");
      }
      publishAction = "freepublish";
    }
    const credential: WechatMpDeveloperCredential = {
      authMode: "developer_api",
      appId: saved.appId,
      appSecret: saved.appSecret,
      accountNickname: saved.accountNickname,
      accountType,
      integrationMode: saved.integrationMode === "publish_and_reply" ? "publish_and_reply" : "publish_only",
      publishAction,
    };
    try {
      return await this.wechatPort.publishArticle(credential, input);
    } catch (error) {
      if (error instanceof WechatMpProviderError) {
        if (error.sessionExpired) await this.credentials.markExpired(input.userId, "wechat_mp");
        throw new PlatformCredentialError(error.status, error.message, error.outcomeUnknown);
      }
      throw error;
    }
  }

  /** Lists the account's draft box. WeChat exposes no public URL for a draft. */
  async listDrafts(userId: number, cursor: string, size: number): Promise<PlatformArticlePage> {
    return this.listAccountArticles(userId, "draft", cursor, size);
  }

  /** Lists the account's published articles. Verified accounts only. */
  async listPublished(userId: number, cursor: string, size: number): Promise<PlatformArticlePage> {
    return this.listAccountArticles(userId, "published", cursor, size);
  }

  private async listAccountArticles(
    userId: number,
    kind: "draft" | "published",
    cursor: string,
    size: number,
  ): Promise<PlatformArticlePage> {
    if (!Number.isSafeInteger(userId) || userId < 1
      || typeof cursor !== "string" || cursor.length > 32
      || !Number.isSafeInteger(size) || size < 1 || size > 20) {
      throw new PlatformCredentialError(400, "公众号列表参数非法");
    }
    const saved = await this.credentials.require(userId, "wechat_mp");
    if (saved.authMode !== "developer_api" || !saved.appId || !saved.appSecret) {
      throw new PlatformCredentialError(409, "请先在发布平台连接中配置微信公众号 AppID 与 AppSecret");
    }
    const credential: WechatMpDeveloperCredential = {
      authMode: "developer_api",
      appId: saved.appId,
      appSecret: saved.appSecret,
      accountNickname: saved.accountNickname,
      accountType: saved.accountType === "verified" ? "verified" : "personal",
      integrationMode: saved.integrationMode === "publish_and_reply" ? "publish_and_reply" : "publish_only",
      publishAction: saved.accountType === "verified" && saved.publishAction === "freepublish" ? "freepublish" : "draft",
    };
    const label = kind === "draft" ? "草稿箱" : "已发布列表";
    try {
      return kind === "draft"
        ? await this.wechatPort.listDrafts(credential, cursor.trim(), size)
        : await this.wechatPort.listPublished(credential, cursor.trim(), size);
    } catch (error) {
      if (error instanceof WechatMpProviderError) {
        if (error.sessionExpired) await this.credentials.markExpired(userId, "wechat_mp");
        throw new PlatformCredentialError(error.status, error.message, error.outcomeUnknown);
      }
      if (error instanceof PlatformCredentialError) throw error;
      console.error(`wechat ${kind} list failed`, error instanceof Error ? error.message : "unknown error");
      throw new PlatformCredentialError(503,
        `公众号${label}获取失败：${error instanceof Error ? error.message : "未知原因"}`);
    }
  }

  async verifyWebhookHandshake(
    appId: string,
    signature: string | null,
    timestamp: string | null,
    nonce: string | null,
    echostr: string | null,
  ): Promise<string> {
    if (!echostr || echostr.length > 256 || /[<>]/.test(echostr)) {
      throw new PlatformCredentialError(400, "微信回调验证参数无效");
    }
    const { credential } = await this.requireActiveWebhookCredential(appId);
    if (!await verifyWechatSignature(signature, timestamp, nonce, credential.callbackToken!)) {
      throw new PlatformCredentialError(403, "微信回调签名校验失败");
    }
    return echostr;
  }

  async handleWebhookMessage(
    appId: string,
    signature: string | null,
    timestamp: string | null,
    nonce: string | null,
    rawXml: string,
  ): Promise<string> {
    if (encoder.encode(rawXml).byteLength > 64 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(rawXml)) {
      throw new PlatformCredentialError(400, "微信回调消息格式无效");
    }
    const { userId, credential } = await this.requireActiveWebhookCredential(appId);
    if (!await verifyWechatSignature(signature, timestamp, nonce, credential.callbackToken!)) {
      throw new PlatformCredentialError(403, "微信回调签名校验失败");
    }

    const toUser = extractXmlTag(rawXml, "ToUserName");
    const fromUser = extractXmlTag(rawXml, "FromUserName");
    const msgType = extractXmlTag(rawXml, "MsgType");
    const event = extractXmlTag(rawXml, "Event");
    if (!toUser || !fromUser) return "success";

    const isTextMessage = msgType === "text";
    const isSubscribeEvent = msgType === "event" && event === "subscribe";
    if (!isTextMessage && !isSubscribeEvent) return "success";

    let replyText = credential.autoReplyText?.trim() ?? "";
    if (isTextMessage && credential.aiReplyEnabled === "true" && this.aiReplyPort) {
      const userMessage = extractXmlTag(rawXml, "Content") ?? "";
      if (userMessage) {
        const msgId = extractXmlTag(rawXml, "MsgId")
          || `${fromUser}:${extractXmlTag(rawXml, "CreateTime") ?? String(Date.now())}`;
        const aiReply = await this.aiReplyPort.generateReply({
          userId,
          appId,
          accountNickname: credential.accountNickname || appId,
          msgId,
          fromOpenId: fromUser,
          userMessage,
          systemPrompt: credential.aiReplyPrompt,
        });
        if (aiReply?.trim()) {
          replyText = aiReply.trim();
        }
      }
    }

    if (!replyText) return "success";

    const nowSeconds = Math.floor(Date.now() / 1000);
    return [
      "<xml>",
      `<ToUserName><![CDATA[${escapeCdata(fromUser)}]]></ToUserName>`,
      `<FromUserName><![CDATA[${escapeCdata(toUser)}]]></FromUserName>`,
      `<CreateTime>${nowSeconds}</CreateTime>`,
      "<MsgType><![CDATA[text]]></MsgType>",
      `<Content><![CDATA[${escapeCdata(replyText)}]]></Content>`,
      "</xml>",
    ].join("");
  }

  private async requireActiveWebhookCredential(appId: string): Promise<{
    userId: number;
    credential: WechatMpDeveloperCredential;
  }> {
    if (!/^wx[0-9a-fA-F]{16}$/.test(appId)) {
      throw new PlatformCredentialError(404, "未找到对应的微信公众号回调配置");
    }
    const binding = await this.webhooks.findByAppId(appId);
    if (!binding || binding.integrationMode !== "publish_and_reply") {
      throw new PlatformCredentialError(404, "当前公众号未启用消息自动回复模式");
    }
    const saved = await this.credentials.require(binding.userId, "wechat_mp");
    if (saved.authMode !== "developer_api" || saved.appId !== appId || saved.integrationMode !== "publish_and_reply" || !saved.callbackToken) {
      throw new PlatformCredentialError(404, "当前公众号未启用消息自动回复模式");
    }
    return {
      userId: binding.userId,
      credential: saved as unknown as WechatMpDeveloperCredential,
    };
  }

  private async readAnySavedCredential(userId: number) {
    try {
      return await this.credentials.requireForVerification(userId, "wechat_mp");
    } catch {
      return null;
    }
  }

  private resolveWebhookBase(requestOrigin: string): string {
    return resolvePlatformPublicOrigin(
      this.env,
      requestOrigin,
      this.env.WECHAT_MP_PUBLIC_WEBHOOK_BASE_URL,
    );
  }
}
