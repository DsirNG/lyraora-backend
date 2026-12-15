export const BALANCE_PROVIDERS = [
  "NEW_API",
  "DEEPSEEK",
  "OPENROUTER",
  "MOONSHOT",
  "SILICONFLOW",
] as const;

export type BalanceProviderType = typeof BALANCE_PROVIDERS[number];

export interface ModelProviderBalanceQuery {
  baseUrl: string;
  balanceProvider: BalanceProviderType;
  apiKey?: string | null;
  balanceToken?: string | null;
  balanceUserId?: string | null;
}

export interface ModelProviderBalanceResult {
  ok: boolean;
  supported: boolean;
  balanceProvider: BalanceProviderType;
  currency?: string;
  remaining?: number | null;
  used?: number | null;
  total?: number | null;
  requestCount?: number | null;
  unlimited?: boolean;
  source?: string;
  latencyMs: number;
  checkedAt: string;
  reason?: string;
  message?: string;
}

export interface ModelProviderBalancePort {
  query(input: ModelProviderBalanceQuery): Promise<ModelProviderBalanceResult>;
}
