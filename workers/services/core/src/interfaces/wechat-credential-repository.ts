export type WechatMiniappEnvironment = "develop" | "trial" | "release";

export interface StoredWechatCredential {
  appId: string;
  encryptedAppSecret: string;
  updatedAt: string;
  envVersion?: WechatMiniappEnvironment;
}

export interface WechatCredentialRepository {
  findWechatCredential(): Promise<StoredWechatCredential | null>;
  saveWechatCredential(appId: string, encryptedAppSecret: string, envVersion?: WechatMiniappEnvironment): Promise<StoredWechatCredential | null>;
  deleteWechatCredential(): Promise<void>;
}
