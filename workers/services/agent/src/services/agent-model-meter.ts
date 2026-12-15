import type { AgentBillingPort, AgentTokenUsage, AgentTurnCharge } from '../interfaces/agent-billing-port.js';
import type { AgentTurnRepository } from '../interfaces/agent-run-repository.js';

/** The model response is the only source of token usage. A handler or replayed tool
 * must not infer another model charge from the last response in the loop. */
export class AgentModelMeter {
  constructor(private readonly journal: AgentTurnRepository, private readonly billing: AgentBillingPort) {}

  async record(userId: number, conversationId: number, runVersion: number, purpose: string,
    response: { model: string; usage: AgentTokenUsage; context?: object }): Promise<void> {
    const modelCallId = `conv:${conversationId}:run:${runVersion}${purpose ? `:${purpose}` : ''}`;
    const charge: AgentTurnCharge = {
      userId, bizType: 'agent-turn', bizKey: modelCallId, bizRef: `conv:${conversationId}`,
      inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens,
      cachedTokens: response.usage.cachedTokens, model: response.model, remark: purpose.includes('compaction:') ? '智能体对话摘要' : '智能体会话单轮执行',
    };
    try {
      const phase = purpose.replace(/^recovery:\d+:?/, "").split(":", 1)[0];
      const main = ["", "continuation", "reflection", "approval-continuation", "receipt-summary", "quiz-start",
        "blog-replan", "presentation-replan", "image-replan"].includes(phase);
      const snapshot = main && response.context ? { conversationId,
        json: JSON.stringify({ ...response.context, runVersion, actual: charge.inputTokens || null }) } : undefined;
      if (this.journal.recordModelCharge && !await this.journal.recordModelCharge(charge, snapshot)) return;
    } catch {
      // A journal outage must not prevent the direct idempotent charge.
      console.error('agent.model.meter-journal-failed', {modelCallId});
    }
    await this.deliver(charge);
  }

  private async deliver(charge: AgentTurnCharge): Promise<void> {
    try {
      await this.billing.chargeTokens(charge);
      await this.journal.ackModelCharge?.(charge.bizKey);
    } catch {
      console.error('agent.model.charge-pending', { modelCallId: charge.bizKey });
    }
  }

  async flush(): Promise<void> {
    for (const charge of await this.journal.pendingModelCharges?.() ?? []) await this.deliver(charge);
  }
}
