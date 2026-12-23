import { verifyAccessToken } from "../auth.js";
import type { IdentityRepository, IdentityUser } from "../interfaces/identity-repository.js";

export type AccessAuthentication =
  | { kind: "unavailable" }
  | { kind: "invalid" }
  | { kind: "authenticated"; user: IdentityUser };

export async function fingerprintAccessToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface PhoneAccessOptions {
  allowUnboundWechat?: boolean | (() => Promise<boolean>);
}

export function hasVerifiedPhoneAccess(
  user: IdentityUser,
  options: { allowUnboundWechat?: boolean } = {},
): boolean {
  if (Boolean(user.phoneHash) || user.role === "ADMIN") return true;
  return Boolean(options.allowUnboundWechat && user.openid);
}

export class IdentityAuthService {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly options: PhoneAccessOptions = {},
  ) {}

  async authenticateAccessToken(
    token: string,
    jwtSecret: string | undefined,
  ): Promise<AccessAuthentication> {
    if (!jwtSecret || new TextEncoder().encode(jwtSecret).byteLength < 32) {
      return { kind: "unavailable" };
    }
    const claims = await verifyAccessToken(token, jwtSecret);
    if (!claims) return { kind: "invalid" };

    const user = await this.identities.findActiveUserForToken(
      Number(claims.sub),
      await fingerprintAccessToken(token),
      Date.now(),
    );
    const tokenVersion = claims.ver === undefined ? 0 : claims.ver;
    if (!user || user.status !== 1
      || !Number.isSafeInteger(tokenVersion)
      || tokenVersion !== (user.authVersion ?? 0)) {
      return { kind: "invalid" };
    }
    if (!hasVerifiedPhoneAccess(user)) {
      if (!user.openid) return { kind: "invalid" };
      const allow = typeof this.options.allowUnboundWechat === "function"
        ? await this.options.allowUnboundWechat()
        : Boolean(this.options.allowUnboundWechat);
      if (!allow) return { kind: "invalid" };
    }
    return { kind: "authenticated", user };
  }
}
