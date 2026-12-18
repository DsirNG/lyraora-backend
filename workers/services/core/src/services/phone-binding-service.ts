import { hashPassword } from "../password.js";
import type { IdentityUser } from "../interfaces/identity-repository.js";
import type {
  PendingPhoneBindRecord,
  PhoneAccountBindingRepository,
  PhoneBindingStateRepository,
} from "../interfaces/phone-binding.js";
import type { SmsLoginService } from "./sms-login-service.js";

const PENDING_BIND_TTL_SECONDS = 600;
const CONFIRM_LINK_TTL_SECONDS = 300;
const TOKEN_HEX_PATTERN = /^[a-f0-9]{64}$/;

export class PhoneBindingError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type PhoneBindingOutcome =
  | { kind: "bound"; user: IdentityUser; createdNewUser: boolean }
  | {
    kind: "needs_confirm_link";
    confirmLinkToken: string;
    targetNickname: string;
    phoneMasked: string;
    identityType: "email" | "wechat";
    identityDisplay: string;
  };

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function dicebearAvatar(seed: string): string {
  return `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(seed)}`;
}

async function openIdSuffix(openid: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(openid));
  return Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class PhoneBindingService {
  constructor(
    private readonly state: PhoneBindingStateRepository,
    private readonly accounts: PhoneAccountBindingRepository,
  ) {}

  async createPendingBind(record: PendingPhoneBindRecord): Promise<string> {
    const token = randomHex(32);
    await this.state.savePendingBind(token, record, PENDING_BIND_TTL_SECONDS);
    return token;
  }

  async bindPhone(
    input: {
      pendingBindToken: unknown;
      phone: unknown;
      code: unknown;
      challenge: unknown;
      consent: unknown;
    },
    smsLogin: SmsLoginService,
    ip: string,
    passwordPepper: string | null,
  ): Promise<PhoneBindingOutcome> {
    if (typeof input.pendingBindToken !== "string" || !TOKEN_HEX_PATTERN.test(input.pendingBindToken)) {
      throw new PhoneBindingError(400, "绑定凭证无效或已过期，请重新登录");
    }
    const pending = await this.state.findPendingBind(input.pendingBindToken);
    if (!pending) {
      throw new PhoneBindingError(400, "绑定凭证无效或已过期，请重新登录");
    }

    const verified = await smsLogin.verifyPhoneCode(
      input.phone,
      input.code,
      input.challenge,
      input.consent,
      ip,
    );

    if (pending.kind === "existing_user") {
      return this.bindExistingUser(input.pendingBindToken, pending.userId, verified);
    }
    if (pending.kind === "new_email") {
      return this.bindNewEmail(input.pendingBindToken, pending.email, verified, passwordPepper);
    }
    return this.bindNewWechat(input.pendingBindToken, pending.openid, verified, passwordPepper);
  }

  async confirmLink(confirmLinkToken: unknown): Promise<IdentityUser> {
    if (typeof confirmLinkToken !== "string" || !TOKEN_HEX_PATTERN.test(confirmLinkToken)) {
      throw new PhoneBindingError(400, "关联确认凭证无效或已过期，请重新验证手机号");
    }
    const record = await this.state.consumeConfirmLink(confirmLinkToken);
    if (!record) {
      throw new PhoneBindingError(400, "关联确认凭证无效或已过期，请重新验证手机号");
    }

    const target = await this.accounts.findById(record.targetUserId);
    if (!target) throw new PhoneBindingError(400, "关联目标账号不存在，请重新登录");
    if (target.status !== 1) throw new PhoneBindingError(403, "该手机号关联的账号已被禁用，请联系管理员");
    if (target.phoneHash !== record.phoneHash) {
      throw new PhoneBindingError(409, "目标账号手机号状态已变更，请重新登录");
    }

    if (record.identityKind === "email") {
      if (target.email && target.email.toLowerCase() === record.identityValue.toLowerCase()) {
        return target;
      }
      if (target.email) {
        throw new PhoneBindingError(409, "该手机号所属账号已绑定其他邮箱，请使用原登录方式登录后在账号设置中处理");
      }
      const linked = await this.accounts.linkEmailToPhoneUser(
        target.id,
        record.identityValue,
        record.phoneMasked,
      );
      if (!linked) {
        throw new PhoneBindingError(409, "邮箱关联失败，该邮箱已被占用或账号状态已变更");
      }
      return linked;
    }

    if (target.openid === record.identityValue) {
      return target;
    }
    if (target.openid) {
      throw new PhoneBindingError(409, "该手机号所属账号已绑定其他微信，请使用原登录方式登录后在账号设置中处理");
    }
    const linked = await this.accounts.linkOpenIdToPhoneUser(
      target.id,
      record.identityValue,
      record.phoneMasked,
    );
    if (!linked) {
      throw new PhoneBindingError(409, "微信关联失败，该微信已被占用或账号状态已变更");
    }
    return linked;
  }

  private async bindExistingUser(
    pendingBindToken: string,
    userId: number,
    verified: { phoneHash: string; phoneMasked: string },
  ): Promise<PhoneBindingOutcome> {
    const currentUser = await this.accounts.findById(userId);
    if (!currentUser) throw new PhoneBindingError(400, "绑定凭证无效或已过期，请重新登录");
    if (currentUser.status !== 1) throw new PhoneBindingError(403, "账号已被禁用，请联系管理员");
    if (currentUser.phoneHash === verified.phoneHash) {
      await this.state.deletePendingBind(pendingBindToken);
      return { kind: "bound", user: currentUser, createdNewUser: false };
    }
    if (currentUser.phoneHash) {
      throw new PhoneBindingError(409, "当前账号已绑定其他手机号，请在账号设置中处理");
    }

    const phoneOwner = await this.accounts.findByPhoneHash(verified.phoneHash);
    if (phoneOwner) {
      if (phoneOwner.status !== 1) {
        throw new PhoneBindingError(403, "该手机号关联的账号已被禁用，请联系管理员");
      }
      if (phoneOwner.id === currentUser.id) {
        await this.state.deletePendingBind(pendingBindToken);
        return { kind: "bound", user: phoneOwner, createdNewUser: false };
      }
      throw new PhoneBindingError(409, "该手机号已绑定其他账号，请更换手机号或使用该手机号登录");
    }

    const updated = await this.accounts.bindPhoneToExistingUser(
      currentUser.id,
      verified.phoneHash,
      verified.phoneMasked,
    );
    if (!updated) {
      const raceOwner = await this.accounts.findByPhoneHash(verified.phoneHash);
      if (raceOwner && raceOwner.id !== currentUser.id) {
        throw new PhoneBindingError(409, "该手机号已绑定其他账号，请更换手机号或使用该手机号登录");
      }
      if (raceOwner && raceOwner.id === currentUser.id) {
        await this.state.deletePendingBind(pendingBindToken);
        return { kind: "bound", user: raceOwner, createdNewUser: false };
      }
      throw new PhoneBindingError(409, "手机号绑定失败，请重试");
    }
    await this.state.deletePendingBind(pendingBindToken);
    return { kind: "bound", user: updated, createdNewUser: false };
  }

  private async bindNewEmail(
    pendingBindToken: string,
    email: string,
    verified: { phoneHash: string; phoneMasked: string },
    passwordPepper: string | null,
  ): Promise<PhoneBindingOutcome> {
    const emailOwner = await this.accounts.findByEmail(email);
    if (emailOwner) {
      if (emailOwner.status !== 1) throw new PhoneBindingError(403, "账号已被禁用，请联系管理员");
      if (emailOwner.phoneHash === verified.phoneHash) {
        await this.state.deletePendingBind(pendingBindToken);
        return { kind: "bound", user: emailOwner, createdNewUser: false };
      }
      throw new PhoneBindingError(409, "该邮箱已关联其他账号，请重新登录");
    }

    const phoneOwner = await this.accounts.findByPhoneHash(verified.phoneHash);
    if (!phoneOwner) {
      if (!passwordPepper) throw new PhoneBindingError(503, "身份服务尚未配置");
      const passwordHash = await hashPassword(randomHex(32), passwordPepper);
      const nickname = email.split("@")[0] || "LyraoraUser";
      let created = await this.accounts.createEmailPhoneUser(
        email,
        passwordHash,
        nickname,
        dicebearAvatar(email),
        verified.phoneHash,
        verified.phoneMasked,
      );
      if (!created) created = await this.accounts.findByPhoneHash(verified.phoneHash);
      if (!created || created.email?.toLowerCase() !== email.toLowerCase()) {
        throw new PhoneBindingError(409, "账号创建冲突，请重试");
      }
      await this.state.deletePendingBind(pendingBindToken);
      return { kind: "bound", user: created, createdNewUser: true };
    }

    if (phoneOwner.status !== 1) {
      throw new PhoneBindingError(403, "该手机号关联的账号已被禁用，请联系管理员");
    }
    if (phoneOwner.email && phoneOwner.email.toLowerCase() === email.toLowerCase()) {
      await this.state.deletePendingBind(pendingBindToken);
      return { kind: "bound", user: phoneOwner, createdNewUser: false };
    }
    if (phoneOwner.email) {
      throw new PhoneBindingError(409, "该手机号所属账号已绑定其他邮箱，请使用原登录方式登录后在账号设置中处理");
    }

    const confirmLinkToken = randomHex(32);
    await this.state.saveConfirmLink(
      confirmLinkToken,
      {
        targetUserId: phoneOwner.id,
        phoneHash: verified.phoneHash,
        phoneMasked: verified.phoneMasked,
        identityKind: "email",
        identityValue: email,
      },
      CONFIRM_LINK_TTL_SECONDS,
    );
    await this.state.deletePendingBind(pendingBindToken);
    return {
      kind: "needs_confirm_link",
      confirmLinkToken,
      targetNickname: phoneOwner.nickname || phoneOwner.username,
      phoneMasked: verified.phoneMasked,
      identityType: "email",
      identityDisplay: email,
    };
  }

  private async bindNewWechat(
    pendingBindToken: string,
    openid: string,
    verified: { phoneHash: string; phoneMasked: string; phoneTail: string },
    passwordPepper: string | null,
  ): Promise<PhoneBindingOutcome> {
    const wechatOwner = await this.accounts.findByOpenId(openid);
    if (wechatOwner) {
      if (wechatOwner.status !== 1) throw new PhoneBindingError(403, "账号已被禁用，请联系管理员");
      if (wechatOwner.phoneHash === verified.phoneHash) {
        await this.state.deletePendingBind(pendingBindToken);
        return { kind: "bound", user: wechatOwner, createdNewUser: false };
      }
      throw new PhoneBindingError(409, "该微信已关联其他账号，请重新登录");
    }

    const phoneOwner = await this.accounts.findByPhoneHash(verified.phoneHash);
    if (!phoneOwner) {
      if (!passwordPepper) throw new PhoneBindingError(503, "身份服务尚未配置");
      const username = `wx_${await openIdSuffix(openid)}`;
      const passwordHash = await hashPassword(randomHex(32), passwordPepper);
      const nickname = `Lyraora${verified.phoneTail}`;
      let created = await this.accounts.createWechatPhoneUser(
        username,
        passwordHash,
        nickname,
        dicebearAvatar(username),
        openid,
        verified.phoneHash,
        verified.phoneMasked,
      );
      if (!created) created = await this.accounts.findByPhoneHash(verified.phoneHash);
      if (!created || created.openid !== openid) {
        throw new PhoneBindingError(409, "账号创建冲突，请重试");
      }
      await this.state.deletePendingBind(pendingBindToken);
      return { kind: "bound", user: created, createdNewUser: true };
    }

    if (phoneOwner.status !== 1) {
      throw new PhoneBindingError(403, "该手机号关联的账号已被禁用，请联系管理员");
    }
    if (phoneOwner.openid === openid) {
      await this.state.deletePendingBind(pendingBindToken);
      return { kind: "bound", user: phoneOwner, createdNewUser: false };
    }
    if (phoneOwner.openid) {
      throw new PhoneBindingError(409, "该手机号所属账号已绑定其他微信，请使用原登录方式登录后在账号设置中处理");
    }

    const confirmLinkToken = randomHex(32);
    await this.state.saveConfirmLink(
      confirmLinkToken,
      {
        targetUserId: phoneOwner.id,
        phoneHash: verified.phoneHash,
        phoneMasked: verified.phoneMasked,
        identityKind: "wechat",
        identityValue: openid,
      },
      CONFIRM_LINK_TTL_SECONDS,
    );
    await this.state.deletePendingBind(pendingBindToken);
    return {
      kind: "needs_confirm_link",
      confirmLinkToken,
      targetNickname: phoneOwner.nickname || phoneOwner.username,
      phoneMasked: verified.phoneMasked,
      identityType: "wechat",
      identityDisplay: "WeChat",
    };
  }
}
