import type { AgentEnvironment } from "../interfaces/agent-environment.js";

function bounded(raw: string | undefined, fallback: number, min: number, max: number) {
  const n = Number(raw);
  return raw?.trim() && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
export function executionPolicy(env: Partial<AgentEnvironment> = {}) {
  return {
    autoContinue: env.AGENT_EXEC_AUTO_CONTINUE !== "false",
    // Count consecutive segments without verified progress, not the lifetime of the job.
    maxSegments: bounded(env.AGENT_EXEC_MAX_SEGMENTS, 8, 1, 8),
    failureLimit: bounded(env.AGENT_EXEC_FAILURE_LIMIT, 2, 1, 3),
    reviewLimit: bounded(env.AGENT_EXEC_REVIEW_LIMIT, 3, 0, 3),
    discovery: env.AGENT_EXEC_AUTO_DISCOVERY !== "false",
    visualReview: env.AGENT_EXEC_VISUAL_REVIEW !== "false",
  };
}
