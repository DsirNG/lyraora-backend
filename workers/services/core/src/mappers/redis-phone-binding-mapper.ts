import type { RedisEnvironment } from "../redis.js";
import {
  consumeEphemeralJson,
  deleteEphemeralJson,
  readEphemeralJson,
  saveEphemeralJson,
} from "../redis.js";
import type {
  PendingPhoneBindRecord,
  PendingPhoneBindSource,
  PendingPhoneLinkRecord,
  PhoneBindingStateRepository,
} from "../interfaces/phone-binding.js";

const PENDING_BIND_NAMESPACE = "phone-bind";
const CONFIRM_LINK_NAMESPACE = "phone-link";
const VALID_SOURCES = new Set<PendingPhoneBindSource>(["email", "wechat", "account"]);

function parsePendingBind(raw: Record<string, unknown> | null): PendingPhoneBindRecord | null {
  if (!raw) return null;
  if (raw.kind === "new_email" && typeof raw.email === "string" && raw.email) {
    return { kind: "new_email", email: raw.email };
  }
  if (raw.kind === "new_wechat" && typeof raw.openid === "string" && raw.openid) {
    return { kind: "new_wechat", openid: raw.openid };
  }
  if (
    raw.kind === "existing_user"
    && typeof raw.userId === "number"
    && Number.isSafeInteger(raw.userId)
    && raw.userId > 0
  ) {
    const source = VALID_SOURCES.has(raw.source as PendingPhoneBindSource)
      ? raw.source as PendingPhoneBindSource
      : "account";
    return { kind: "existing_user", userId: raw.userId, source };
  }
  return null;
}

function parseConfirmLink(raw: Record<string, unknown> | null): PendingPhoneLinkRecord | null {
  if (!raw) return null;
  if (
    typeof raw.targetUserId === "number"
    && Number.isSafeInteger(raw.targetUserId)
    && raw.targetUserId > 0
    && typeof raw.phoneHash === "string"
    && raw.phoneHash
    && typeof raw.phoneMasked === "string"
    && raw.phoneMasked
    && (raw.identityKind === "email" || raw.identityKind === "wechat")
    && typeof raw.identityValue === "string"
    && raw.identityValue
  ) {
    return {
      targetUserId: raw.targetUserId,
      phoneHash: raw.phoneHash,
      phoneMasked: raw.phoneMasked,
      identityKind: raw.identityKind,
      identityValue: raw.identityValue,
    };
  }
  return null;
}

export class RedisPhoneBindingMapper implements PhoneBindingStateRepository {
  constructor(private readonly env: RedisEnvironment) {}

  savePendingBind(token: string, record: PendingPhoneBindRecord, ttlSeconds: number): Promise<void> {
    return saveEphemeralJson(
      this.env,
      PENDING_BIND_NAMESPACE,
      token,
      record as unknown as Record<string, unknown>,
      ttlSeconds,
    );
  }

  async findPendingBind(token: string): Promise<PendingPhoneBindRecord | null> {
    return parsePendingBind(await readEphemeralJson(this.env, PENDING_BIND_NAMESPACE, token));
  }

  deletePendingBind(token: string): Promise<void> {
    return deleteEphemeralJson(this.env, PENDING_BIND_NAMESPACE, token);
  }

  saveConfirmLink(token: string, record: PendingPhoneLinkRecord, ttlSeconds: number): Promise<void> {
    return saveEphemeralJson(
      this.env,
      CONFIRM_LINK_NAMESPACE,
      token,
      { status: "PENDING", exchangeCode: token, ...record },
      ttlSeconds,
    );
  }

  async consumeConfirmLink(token: string): Promise<PendingPhoneLinkRecord | null> {
    const raw = await consumeEphemeralJson(
      this.env,
      CONFIRM_LINK_NAMESPACE,
      token,
      "PENDING",
      token,
    );
    return parseConfirmLink(raw);
  }
}
