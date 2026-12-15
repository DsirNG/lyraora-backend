import {
  BALANCE_PROVIDERS,
  type BalanceProviderType,
  type ModelProviderBalancePort,
  type ModelProviderBalanceResult,
} from "../interfaces/model-provider-balance.js";
import { ModelProviderService } from "./model-provider-service.js";
import { decryptSecret } from "./secret-service.js";

export function normalizeBalanceProvider(value: unknown): BalanceProviderType | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase();
  if (!upper) return null;
  return (BALANCE_PROVIDERS as readonly string[]).includes(upper)
    ? upper as BalanceProviderType
    : undefined;
}

export class ModelProviderBalanceService {
  constructor(
    private readonly providers: ModelProviderService,
    private readonly remote: ModelProviderBalancePort,
  ) {}

  async queryForProvider(id: number, encryptionKey?: string): Promise<ModelProviderBalanceResult | null> {
    const provider = await this.providers.find(id);
    if (!provider) return null;
    const balanceProvider = normalizeBalanceProvider(provider.balanceProvider);
    if (!balanceProvider) {
      return {
        ok: false,
        supported: false,
        balanceProvider: "NEW_API",
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        reason: "not_configured",
        message: "该供应商未开启余额查询",
      };
    }
    const [apiKey, balanceToken] = await Promise.all([
      provider.encryptedApiKey ? decryptSecret(provider.encryptedApiKey, encryptionKey) : Promise.resolve(null),
      provider.encryptedBalanceToken ? decryptSecret(provider.encryptedBalanceToken, encryptionKey) : Promise.resolve(null),
    ]);
    return this.remote.query({
      baseUrl: provider.baseUrl,
      balanceProvider,
      apiKey,
      balanceToken,
      balanceUserId: provider.balanceUserId ?? null,
    });
  }

  async testBalance(
    input: {
      providerId?: number;
      baseUrl?: string;
      apiKey?: string;
      balanceProvider: BalanceProviderType;
      balanceToken?: string;
      balanceUserId?: string | null;
    },
    encryptionKey?: string,
  ): Promise<ModelProviderBalanceResult> {
    const provider = input.providerId ? await this.providers.find(input.providerId) : null;
    if (input.providerId && !provider) {
      return {
        ok: false,
        supported: true,
        balanceProvider: input.balanceProvider,
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        reason: "provider_missing",
        message: "供应商不存在",
      };
    }
    const baseUrl = input.baseUrl?.trim() || provider?.baseUrl || "";
    const apiKey = input.apiKey?.trim()
      || (provider?.encryptedApiKey ? await decryptSecret(provider.encryptedApiKey, encryptionKey) : null);
    const balanceToken = input.balanceToken?.trim()
      || (provider?.encryptedBalanceToken ? await decryptSecret(provider.encryptedBalanceToken, encryptionKey) : null);
    const balanceUserId = input.balanceUserId !== undefined
      ? (input.balanceUserId?.trim() || null)
      : (provider?.balanceUserId ?? null);

    return this.remote.query({
      baseUrl,
      balanceProvider: input.balanceProvider,
      apiKey,
      balanceToken,
      balanceUserId,
    });
  }
}
