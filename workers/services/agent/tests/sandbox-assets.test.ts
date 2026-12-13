import test from "node:test";
import assert from "node:assert/strict";
import { AgentCodeSandboxService } from "../src/services/agent-code-sandbox-service.js";

test("mounts nine owned originals in requested order and rejects foreign assets before execution", async () => {
  let calls = 0;
  const ids = [8, 5, 7, 4, 9, 6, 1, 3, 2];
  const service = new AgentCodeSandboxService({}, {
    configured: true,
    async execute({ inputs }) {
      calls++;
      assert.deepEqual(inputs.map(file => file.bytes[0]), ids);
      return { exitCode: 0, timedOut: false, outputFiles: [], inspectImages: [], mountedInputs: inputs.map(file => file.name) };
    },
  }, { async readOwned(owner, id) {
    return owner === 42 ? { bytes: Uint8Array.of(id), contentType: "image/png" } : null;
  } });
  const run = (owner, assetIds) => service.execute(owner, 1, 1, "test", { code: "pass", assetIds });
  assert.equal((await run(42, ids)).mountedInputs[8], "asset_09_2.png");
  await assert.rejects(run(43, ids), { status: 404 });
  await assert.rejects(run(42, [...ids, 10, 11]), { status: 400 });
  assert.equal(calls, 1);
});
