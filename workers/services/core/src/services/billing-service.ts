import type {
  BillingLedgerInput,
  BillingModelPrice,
  BillingModelPriceInput,
  BillingRepository,
} from "../interfaces/billing-repository.js";

export class BillingService {
  constructor(private readonly billing: BillingRepository) {}

  applySmsPoints(user: number, key: string, amount: number, refund: number | null) {
    return this.billing.applySmsPoints(user, key, amount, refund);
  }

  findModelPrice(model: string | null): Promise<BillingModelPrice | null> {
    return model ? this.billing.findModelPrice(model) : Promise.resolve(null);
  }

  listModelPrices(): Promise<BillingModelPrice[]> {
    return this.billing.listModelPrices();
  }

  async pricingCatalog() {
    const [models, prices] = await Promise.all([
      this.billing.listProviderModels(), this.billing.listModelPrices(),
    ]);
    const saved = new Map(prices.map(price => [price.model, price]));
    const catalog = models.map(model => {
      const price = saved.get(model);
      saved.delete(model);
      return { model, price, listed: true };
    });
    // Keep overrides manageable even when the last provider drops a model.
    for (const [model, price] of saved) catalog.push({ model, price, listed: false });
    return catalog;
  }

  deleteModelPrice(model: string): Promise<void> {
    return this.billing.deleteModelPrice(model);
  }

  upsertModelPrice(input: BillingModelPriceInput): Promise<BillingModelPrice | null> {
    return this.billing.upsertModelPrice(input);
  }

  appendLedger(input: BillingLedgerInput): Promise<void> {
    return this.billing.appendLedger(input);
  }

  grantRegistrationPoints(
    userId: number,
    amount: number,
    unitPrice: string,
    enabled: boolean,
  ): Promise<void> {
    return this.billing.grantRegistrationPoints(userId, amount, unitPrice, enabled);
  }

  async wallet(userId: number) {
    if (this.billing.wallet) return this.billing.wallet(userId);
    const balance = await this.balance(userId);
    return { balance, subscriptionBalance: 0, permanentBalance: balance, smsEligibleBalance: balance, nextExpiry: null };
  }

  balance(userId: number): Promise<number> {
    return this.billing.findBalance(userId);
  }

  consumedToday(userId: number): Promise<number> {
    return this.billing.findConsumedToday(userId);
  }

  pageLedger(userId: number, size: number, offset: number) {
    return this.billing.pageLedger(userId, size, offset);
  }

  grantByKey(userId: number, bizKey: string, amount: number, unitPrice: string): Promise<void> {
    return this.billing.grantByKey(userId, bizKey, amount, unitPrice);
  }

  transferBalance(fromUserId: number, toUserId: number, bizKey: string, unitPrice: string, remark: string) {
    return this.billing.transferBalance(fromUserId, toUserId, bizKey, unitPrice, remark);
  }
}
