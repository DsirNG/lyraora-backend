import type { AgentTool } from "./agent-tool-runtime.js";
import type { AgentToolApprovalService } from "./agent-tool-approval-service.js";

export function createPublishPostTool(
  approvals: AgentToolApprovalService,
  userId: number,
  conversationId: number,
  runVersion: number,
  onApproval: (eventId: number, approval: unknown) => void,
  leaseOwner?: string,
): AgentTool {
  return {
    definition: () => ({ name: "publish_post", description: "发布博客文章", parameters: {}, readOnly: false }),
    execute: async (context, args) => {
      const approval = await approvals.requestPublishPost(userId, conversationId, runVersion, args, context.invocationId, leaseOwner);
      onApproval(approval.eventId, approval.approval);
      return { ok: true, data: approval.approval };
    },
  };
}
