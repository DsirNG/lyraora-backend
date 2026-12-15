import { readdirSync, readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { TestD1 } from "./d1.js";
import { D1AgentRunMapper } from "../../src/mappers/d1-agent-run-mapper.js";
import { AgentRunService } from "../../src/services/agent-run-service.js";
import type { AgentContentToolsService } from "../../src/services/agent-content-tools-service.js";
import type { AgentToolApprovalService } from "../../src/services/agent-tool-approval-service.js";

const dir = new URL("../../migrations/", import.meta.url);
const schema = readdirSync(dir).filter(n => n.endsWith(".sql")).sort()
  .map(name => readFileSync(new URL(name, dir), "utf8")).join("\n");

/** Use production SQL. Only model responses and downstream services are simulated. */
export function turnFixture(t: TestContext) {
  const db = new TestD1(schema);
  t.after(() => db.raw.close());
  db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(7,42,'test','ready',0)`);
  const repo = new D1AgentRunMapper(db as any);
  const bills: string[] = [];
  function runs(script: (string | ReturnType<typeof call>[])[], content?: AgentContentToolsService, approvals?: AgentToolApprovalService) {
    const service = new AgentRunService(repo, {
      async candidates() { return { managed: true, endpoints: [{ model: "local" }] } as any; },
    }, { async ensureAvailable() { return true; }, async chargeTokens(c) { bills.push(c.bizKey); } },
    approvals, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, content);
    let index = 0;
    t.mock.method(service as any, "callModel", async (_endpoints: unknown, _messages: unknown, delta: (s: string) => Promise<void>) => {
      const item = script[index++];
      if (!item) throw new Error("Unexpected model call");
      if (typeof item === "string") await delta(item);
      return { model: "local", thought: "", toolCalls: Array.isArray(item) ? item : [],
        usage: { inputTokens: index * 100, outputTokens: 10, cachedTokens: 0 } };
    });
    return service;
  }
  return { db, repo, bills, runs };
}

export function call(name: string, args: Record<string, unknown>) {
  return { name, arguments: JSON.stringify(args), callId: crypto.randomUUID() };
}
