import test from "node:test";
import assert from "node:assert/strict";
import { handleAgentConversationRequest } from "../.test-build/controllers/agent-conversation-controller.js";
import { handleAgentRunRequest } from "../.test-build/controllers/agent-run-controller.js";

for (const [suffix, handle] of [["", handleAgentConversationRequest], ["/1/messages", handleAgentRunRequest]]) {
  test("long message, UTF-8 byte cap and attachment limits on conversations" + suffix, async () => {
    let received;
    const service = {
      create: async (_, text) => { received = text; return { id: 1 }; },
      claimTurn: async (_, __, text) => { received = text; return 1; },
      executeTurn: async () => ({ ok: true }),
    };
    const send = (content, count = 0) => handle(new Request("https://test.invalid/api/agent/conversations" + suffix, {
      method: "POST", body: JSON.stringify({ content, attachments: Array.from({length: count}, (_, id) => ({id: id + 1})) }),
    }), service, async () => 42);
    const full = "中".repeat(50_000);
    assert.equal((await send(full, 10)).status, 200);
    assert.equal(received, full);
    assert.equal((await send(full + "字")).status, 400);
    assert.equal((await send("test", 11)).status, 400);
    const large = await send("中".repeat(180_000));
    assert.equal(large.status, 413);
    assert.equal((await large.json()).code, 413);
  });
}
