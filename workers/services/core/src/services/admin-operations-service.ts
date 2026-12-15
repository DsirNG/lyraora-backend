import type {
  AdminOperationsRepository,
  OperationsQuery,
} from "../interfaces/admin-operations-repository.js";
export class AdminOperationsService {
  constructor(private readonly repository: AdminOperationsRepository) {}
  overview(query: OperationsQuery) {
    return this.repository.overview(query);
  }
  ledger(query: OperationsQuery) {
    return this.repository.ledger(query);
  }
  user(id: number) {
    return this.repository.user(id);
  }
  async grant(
    operatorId: number,
    userId: number,
    amount: number,
    key: string,
    reason: string,
    direction: "grant" | "deduct" = "grant",
  ) {
    if (!(await this.repository.user(userId))) return "missing";
    return this.repository.grant(operatorId, userId, amount, key, reason, direction);
  }
}
