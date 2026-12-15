import type { IdentityUser } from "./identity-repository.js";

export type PendingPhoneBindSource = "email" | "wechat" | "account";

export type PendingPhoneBindRecord =
  | { kind: "new_email"; email: string }
  | { kind: "new_wechat"; openid: string }
  | { kind: "existing_user"; userId: number; source: PendingPhoneBindSource };

export interface PendingPhoneLinkRecord {
  targetUserId: number;
  phoneHash: string;
  phoneMasked: string;
  identityKind: "email" | "wechat";
  identityValue: string;
}

export interface PhoneBindingStateRepository {
  savePendingBind(token: string, record: PendingPhoneBindRecord, ttlSeconds: number): Promise<void>;
  findPendingBind(token: string): Promise<PendingPhoneBindRecord | null>;
  deletePendingBind(token: string): Promise<void>;
  saveConfirmLink(token: string, record: PendingPhoneLinkRecord, ttlSeconds: number): Promise<void>;
  consumeConfirmLink(token: string): Promise<PendingPhoneLinkRecord | null>;
}

export interface PhoneAccountBindingRepository {
  findByPhoneHash(phoneHash: string): Promise<IdentityUser | null>;
  findById(userId: number): Promise<IdentityUser | null>;
  findByEmail(email: string): Promise<IdentityUser | null>;
  findByOpenId(openid: string): Promise<IdentityUser | null>;
  bindPhoneToExistingUser(userId: number, phoneHash: string, phoneMasked: string): Promise<IdentityUser | null>;
  createEmailPhoneUser(
    email: string,
    passwordHash: string,
    nickname: string,
    avatar: string,
    phoneHash: string,
    phoneMasked: string,
  ): Promise<IdentityUser | null>;
  createWechatPhoneUser(
    username: string,
    passwordHash: string,
    nickname: string,
    avatar: string,
    openid: string,
    phoneHash: string,
    phoneMasked: string,
  ): Promise<IdentityUser | null>;
  linkEmailToPhoneUser(userId: number, email: string, phoneMasked: string): Promise<IdentityUser | null>;
  linkOpenIdToPhoneUser(userId: number, openid: string, phoneMasked: string): Promise<IdentityUser | null>;
}
