import assert from "node:assert/strict";
import test from "node:test";
import { consumeChatStream } from "../.test-build/services/agent-run-service.js";

const part = text => ({type: "summary_text", text});
const item = (...texts) => ({type: "reasoning", summary: texts.map(part)});
const delta = (text, output_index = 0, summary_index = 0) =>
  ({type: "response.reasoning_summary_text.delta", output_index, summary_index, delta: text});
const complete = (...output) => ({type: "response.completed", response: {output}});
async function read(...events) {
  const stream = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  const answer = [];
  const result = await consumeChatStream(new Response(stream), {apiStyle: "RESPONSES"}, async text => answer.push(text));
  assert.deepEqual(answer, []);
  return result.thought;
}

test("a streamed heading can be completed by text.done, part.done, item.done or the final response", async () => {
  const title = "**Planning deck structure**";
  const body = title + "\n\n用三页分别说明三个战略主题。";
  const end = [
    {type: "response.reasoning_summary_text.done", text: body},
    {type: "response.reasoning_summary_part.done", part: part(body)},
    {type: "response.output_item.done", item: item(body)},
    complete(item(body)),
  ];
  for (const snapshot of end) assert.equal(await read(delta(title), snapshot), body);
  assert.equal(await read(delta(title), ...end), body);
  assert.equal(await read(delta(body), complete(item(title))), body);
});

test("public summaries retain output and part order across tool calls and incomplete streams", async () => {
  assert.equal(await read(delta("C", 2), delta("B", 0, 1), delta("A"), delta("1"),
    complete(item("A1", "B"), {type: "function_call"}, item("C", "D"))), "A1\n\nB\n\nC\n\nD");
  assert.equal(await read(complete(item("Only the final summary"))), "Only the final summary");
  assert.equal(await read(delta("Title only")), "Title only");
  assert.equal((await read(delta("x".repeat(15000)), delta("y", 1))).length, 12000);
});

test("Responses shows only public summary text and ignores internal and encrypted fields", async () => {
  const hidden = {type: "reasoning", content: [{type: "reasoning_text", text: "private"}], encrypted_content: "opaque"};
  assert.equal(await read({type: "response.reasoning_text.delta", delta: "private"},
    {type: "response.reasoning_text.done", text: "private"}, {type: "response.output_item.done", item: hidden},
    complete(hidden)), undefined);
  assert.equal(await read(complete({...hidden, summary: [part("Public"), ...hidden.content]})), "Public");
});
