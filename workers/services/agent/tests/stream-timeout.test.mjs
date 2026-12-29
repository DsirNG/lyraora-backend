import assert from "node:assert/strict";
import test from "node:test";
import { consumeChatStream, createStreamTimeout } from "../.test-build/services/agent-run-service.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("createStreamTimeout keeps healthy active streams alive past firstChunkMs and idleMs", async () => {
  const parent = new AbortController();
  const watchdog = createStreamTimeout(parent.signal, {
    firstChunkMs: 60,
    idleMs: 60,
    maxTotalMs: 500,
  });
  try {
    for (let i = 0; i < 4; i++) {
      await wait(30);
      watchdog.touch();
    }
    // 120ms elapsed (> firstChunkMs=60 and > idleMs=60), still alive because touch() refreshed idle timer.
    assert.equal(watchdog.signal.aborted, false);
    assert.equal(watchdog.timedOut(), false);
  } finally {
    watchdog.dispose();
  }
});

test("createStreamTimeout aborts with stream_idle_timeout when an active stream stalls", async () => {
  const parent = new AbortController();
  const watchdog = createStreamTimeout(parent.signal, {
    firstChunkMs: 200,
    idleMs: 50,
    maxTotalMs: 500,
  });
  try {
    watchdog.touch();
    await wait(90);
    assert.equal(watchdog.signal.aborted, true);
    assert.equal(watchdog.timedOut(), true);
    assert.equal(watchdog.signal.reason, "stream_idle_timeout");
  } finally {
    watchdog.dispose();
  }
});

test("createStreamTimeout enforces maxTotalMs ceiling even when chunks keep arriving", async () => {
  const parent = new AbortController();
  const watchdog = createStreamTimeout(parent.signal, {
    firstChunkMs: 200,
    idleMs: 200,
    maxTotalMs: 70,
  });
  try {
    await wait(30);
    watchdog.touch();
    await wait(70);
    assert.equal(watchdog.signal.aborted, true);
    assert.equal(watchdog.timedOut(), true);
    assert.equal(watchdog.signal.reason, "max_total_timeout");
  } finally {
    watchdog.dispose();
  }
});

test("createStreamTimeout distinguishes parent cancellation from timeout", () => {
  const parent = new AbortController();
  const watchdog = createStreamTimeout(parent.signal, {
    firstChunkMs: 500,
    idleMs: 500,
    maxTotalMs: 500,
  });
  try {
    parent.abort("user_cancel");
    assert.equal(watchdog.signal.aborted, true);
    assert.equal(watchdog.timedOut(), false);
  } finally {
    watchdog.dispose();
  }
});

test("createStreamTimeout fires onSlowWait once if no data arrives and exposes abort reason", async () => {
  const parent = new AbortController();
  let slowCalls = 0;
  const watchdog = createStreamTimeout(parent.signal, {
    firstChunkMs: 120,
    idleMs: 120,
    slowWaitMs: 30,
    onSlowWait: () => { slowCalls += 1; },
  });
  try {
    await wait(60);
    assert.equal(slowCalls, 1);
    assert.equal(watchdog.timedOut(), false);
    await wait(90);
    assert.equal(watchdog.timedOut(), true);
    assert.equal(watchdog.reason(), "first_chunk_timeout");
  } finally {
    watchdog.dispose();
  }
});

test("consumeChatStream ignores SSE keepalive comments when resetting the stream watchdog", async () => {
  let activityCalls = 0;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(": keepalive\n\n"));
      controller.enqueue(encoder.encode("   \n\n"));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  let text = "";
  await consumeChatStream(
    response,
    { providerId: 1, baseUrl: "https://example.test", apiKey: "k", model: "m", apiStyle: "CHAT_COMPLETIONS", reasoningEfforts: [] },
    async (delta) => { text += delta; },
    () => { activityCalls += 1; },
  );
  assert.equal(text, "ok");
  assert.equal(activityCalls, 1);
});
