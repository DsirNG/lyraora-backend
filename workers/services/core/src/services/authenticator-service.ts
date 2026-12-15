import {
  AuthenticatorError,
  type AuthenticatorAccountView,
  type AuthenticatorCipher,
  type AuthenticatorExportView,
  type AuthenticatorRepository,
  type CreateAuthenticatorInput,
  type StoredAuthenticatorAccount,
  type UpdateAuthenticatorInput,
} from "../interfaces/authenticator-repository.js";
import {
  buildOtpauthUri,
  computeTotpWindow,
  maskTotpSecret,
  normalizeAlgorithm,
  normalizeBase32Secret,
  normalizeDigits,
  normalizePeriod,
  parseOtpauthUri,
  type ParsedTotpSpec,
} from "./totp-generator.js";

const MAX_ACCOUNTS_PER_USER = 200;
const MAX_IMPORT_BATCH_SIZE = 100;
const SAFE_RECORD_ID = /^[a-f0-9]{16,64}$/;

function createRecordId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function sanitizeLabelField(value: string | undefined, maxLength: number): string {
  if (!value) return "";
  // Strip control characters so exported otpauth URIs and UI labels stay clean.
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxLength);
}

function normalizeCreateSpec(input: CreateAuthenticatorInput): ParsedTotpSpec {
  if (input.otpauthUri && input.otpauthUri.trim()) {
    const parsed = parseOtpauthUri(input.otpauthUri);
    const overrideIssuer = sanitizeLabelField(input.issuer, 80);
    const overrideAccount = sanitizeLabelField(input.accountName, 120);
    return {
      ...parsed,
      issuer: overrideIssuer || parsed.issuer,
      accountName: overrideAccount || parsed.accountName,
    };
  }

  const secret = normalizeBase32Secret(input.secret ?? "");
  const issuer = sanitizeLabelField(input.issuer, 80);
  const accountName = sanitizeLabelField(input.accountName, 120);
  if (!accountName && !issuer) {
    throw new AuthenticatorError(400, "请填写服务名称或账号名称");
  }

  return {
    issuer,
    accountName: accountName || issuer,
    secret,
    algorithm: normalizeAlgorithm(input.algorithm),
    digits: normalizeDigits(input.digits),
    period: normalizePeriod(input.period),
  };
}

/** Coordinates encrypted TOTP account storage, server-clock code generation, and QR backup export. */
export class AuthenticatorService {
  constructor(
    private readonly repository: AuthenticatorRepository,
    private readonly cipher: AuthenticatorCipher,
  ) {}

  private async toView(
    stored: StoredAuthenticatorAccount,
    nowMs: number,
    decryptedSecret?: string,
  ): Promise<AuthenticatorAccountView> {
    const secret =
      decryptedSecret ??
      (await this.cipher.decrypt(stored.userId, stored.id, stored.encryptedSecret));
    const window = await computeTotpWindow(
      secret,
      stored.algorithm,
      stored.digits,
      stored.period,
      nowMs,
    );
    return {
      id: stored.id,
      issuer: stored.issuer,
      accountName: stored.accountName,
      code: window.code,
      nextCode: window.nextCode,
      secretHint: maskTotpSecret(secret),
      algorithm: stored.algorithm,
      digits: stored.digits,
      period: stored.period,
      validFromMs: window.validFromMs,
      expiresAtMs: window.expiresAtMs,
      sortOrder: stored.sortOrder,
      isPinned: stored.isPinned,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  async listAccounts(
    userId: number,
    nowMs = Date.now(),
  ): Promise<{ serverTimeMs: number; items: AuthenticatorAccountView[] }> {
    const rows = await this.repository.listByUser(userId);
    const items = await Promise.all(rows.map((row) => this.toView(row, nowMs)));
    return { serverTimeMs: nowMs, items };
  }

  async createAccount(
    userId: number,
    input: CreateAuthenticatorInput,
    nowMs = Date.now(),
  ): Promise<{ serverTimeMs: number; item: AuthenticatorAccountView }> {
    const spec = normalizeCreateSpec(input);
    const currentCount = await this.repository.countByUser(userId);
    if (currentCount >= MAX_ACCOUNTS_PER_USER) {
      throw new AuthenticatorError(409, "2FA 令牌数量已达 200 条上限");
    }

    const fingerprint = await this.cipher.fingerprint(
      userId,
      spec.secret,
      spec.algorithm,
      spec.digits,
      spec.period,
    );
    const existing = await this.repository.findByFingerprint(userId, fingerprint);
    if (existing) {
      throw new AuthenticatorError(409, "该 2FA 密钥已存在，无需重复添加");
    }

    const id = createRecordId();
    const encryptedSecret = await this.cipher.encrypt(userId, id, spec.secret);
    const stored: StoredAuthenticatorAccount = {
      id,
      userId,
      issuer: spec.issuer,
      accountName: spec.accountName,
      encryptedSecret,
      secretFingerprint: fingerprint,
      algorithm: spec.algorithm,
      digits: spec.digits,
      period: spec.period,
      sortOrder: 0,
      isPinned: Boolean(input.isPinned),
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    const result = await this.repository.insert(stored);
    if (result === "duplicate") {
      throw new AuthenticatorError(409, "该 2FA 密钥已存在，无需重复添加");
    }

    return {
      serverTimeMs: nowMs,
      item: await this.toView(stored, nowMs, spec.secret),
    };
  }

  async importAccounts(
    userId: number,
    inputs: CreateAuthenticatorInput[],
    nowMs = Date.now(),
  ): Promise<{
    serverTimeMs: number;
    importedCount: number;
    skippedDuplicates: number;
    items: AuthenticatorAccountView[];
  }> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new AuthenticatorError(400, "未检测到可导入的 2FA 账号");
    }
    if (inputs.length > MAX_IMPORT_BATCH_SIZE) {
      throw new AuthenticatorError(400, "单次批量导入最多支持 100 个 2FA 账号");
    }

    const specs = inputs.map((entry) => normalizeCreateSpec(entry));
    let currentCount = await this.repository.countByUser(userId);
    const seenFingerprints = new Set<string>();
    const createdViews: AuthenticatorAccountView[] = [];
    let skippedDuplicates = 0;

    for (let index = 0; index < specs.length; index += 1) {
      const spec = specs[index]!;
      const fingerprint = await this.cipher.fingerprint(
        userId,
        spec.secret,
        spec.algorithm,
        spec.digits,
        spec.period,
      );
      if (seenFingerprints.has(fingerprint)) {
        skippedDuplicates += 1;
        continue;
      }
      seenFingerprints.add(fingerprint);

      const existing = await this.repository.findByFingerprint(userId, fingerprint);
      if (existing) {
        skippedDuplicates += 1;
        continue;
      }

      if (currentCount >= MAX_ACCOUNTS_PER_USER) {
        throw new AuthenticatorError(409, "2FA 令牌数量已达 200 条上限");
      }

      const id = createRecordId();
      const timestamp = nowMs + index;
      const encryptedSecret = await this.cipher.encrypt(userId, id, spec.secret);
      const stored: StoredAuthenticatorAccount = {
        id,
        userId,
        issuer: spec.issuer,
        accountName: spec.accountName,
        encryptedSecret,
        secretFingerprint: fingerprint,
        algorithm: spec.algorithm,
        digits: spec.digits,
        period: spec.period,
        sortOrder: 0,
        isPinned: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const outcome = await this.repository.insert(stored);
      if (outcome === "duplicate") {
        skippedDuplicates += 1;
        continue;
      }
      currentCount += 1;
      createdViews.push(await this.toView(stored, nowMs, spec.secret));
    }

    return {
      serverTimeMs: nowMs,
      importedCount: createdViews.length,
      skippedDuplicates,
      items: createdViews,
    };
  }

  async updateAccount(
    userId: number,
    id: string,
    patch: UpdateAuthenticatorInput,
    nowMs = Date.now(),
  ): Promise<{ serverTimeMs: number; item: AuthenticatorAccountView }> {
    if (!SAFE_RECORD_ID.test(id)) {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }
    const existing = await this.repository.findById(userId, id);
    if (!existing) {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }

    const nextIssuer =
      patch.issuer !== undefined ? sanitizeLabelField(patch.issuer, 80) : existing.issuer;
    const nextAccountName =
      patch.accountName !== undefined
        ? sanitizeLabelField(patch.accountName, 120)
        : existing.accountName;
    if (!nextAccountName && !nextIssuer) {
      throw new AuthenticatorError(400, "请填写服务名称或账号名称");
    }

    const currentPlainSecret = await this.cipher.decrypt(
      userId,
      existing.id,
      existing.encryptedSecret,
    );
    const hasSecretChange = Boolean(patch.secret && patch.secret.trim());
    const nextSecret = hasSecretChange
      ? normalizeBase32Secret(patch.secret!)
      : currentPlainSecret;
    const nextAlgorithm =
      patch.algorithm !== undefined ? normalizeAlgorithm(patch.algorithm) : existing.algorithm;
    const nextDigits =
      patch.digits !== undefined ? normalizeDigits(patch.digits) : existing.digits;
    const nextPeriod =
      patch.period !== undefined ? normalizePeriod(patch.period) : existing.period;

    const secretChangedOrParamsChanged =
      nextSecret !== currentPlainSecret ||
      nextAlgorithm !== existing.algorithm ||
      nextDigits !== existing.digits ||
      nextPeriod !== existing.period;

    const nextFingerprint = secretChangedOrParamsChanged
      ? await this.cipher.fingerprint(
          userId,
          nextSecret,
          nextAlgorithm,
          nextDigits,
          nextPeriod,
        )
      : existing.secretFingerprint;

    const nextEncryptedSecret =
      nextSecret !== currentPlainSecret
        ? await this.cipher.encrypt(userId, existing.id, nextSecret)
        : existing.encryptedSecret;

    let nextSortOrder = existing.sortOrder;
    if (patch.sortOrder !== undefined) {
      const parsedOrder = Number(patch.sortOrder);
      if (!Number.isInteger(parsedOrder) || parsedOrder < -100000 || parsedOrder > 100000) {
        throw new AuthenticatorError(400, "排序参数无效");
      }
      nextSortOrder = parsedOrder;
    }

    const updatedRecord: StoredAuthenticatorAccount = {
      ...existing,
      issuer: nextIssuer,
      accountName: nextAccountName || nextIssuer,
      encryptedSecret: nextEncryptedSecret,
      secretFingerprint: nextFingerprint,
      algorithm: nextAlgorithm,
      digits: nextDigits,
      period: nextPeriod,
      sortOrder: nextSortOrder,
      isPinned: patch.isPinned !== undefined ? Boolean(patch.isPinned) : existing.isPinned,
      updatedAt: nowMs,
    };

    const status = await this.repository.update(updatedRecord);
    if (status === "not_found") {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }
    if (status === "duplicate") {
      throw new AuthenticatorError(409, "该 2FA 密钥已存在，无需重复添加");
    }

    return {
      serverTimeMs: nowMs,
      item: await this.toView(updatedRecord, nowMs, nextSecret),
    };
  }

  async deleteAccount(userId: number, id: string): Promise<void> {
    if (!SAFE_RECORD_ID.test(id)) {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }
    const deleted = await this.repository.deleteById(userId, id);
    if (!deleted) {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }
  }

  async exportAccount(userId: number, id: string): Promise<AuthenticatorExportView> {
    if (!SAFE_RECORD_ID.test(id)) {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }
    const existing = await this.repository.findById(userId, id);
    if (!existing) {
      throw new AuthenticatorError(404, "2FA 令牌不存在");
    }
    const secret = await this.cipher.decrypt(userId, existing.id, existing.encryptedSecret);
    const otpauthUri = buildOtpauthUri({
      issuer: existing.issuer,
      accountName: existing.accountName,
      secret,
      algorithm: existing.algorithm,
      digits: existing.digits,
      period: existing.period,
    });
    return {
      id: existing.id,
      issuer: existing.issuer,
      accountName: existing.accountName,
      secret,
      algorithm: existing.algorithm,
      digits: existing.digits,
      period: existing.period,
      otpauthUri,
    };
  }
}
