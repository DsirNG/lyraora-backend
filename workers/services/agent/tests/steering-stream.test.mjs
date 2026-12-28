import assert from 'node:assert/strict';
import test from 'node:test';
import { testD1 } from '../../../scripts/test-d1.mjs';
import { handleAgentRunRequest } from '../.test-build/controllers/agent-run-controller.js';
import { D1AgentRunMapper } from '../.test-build/mappers/d1-agent-run-mapper.js';
import { AgentRunService } from '../.test-build/services/agent-run-service.js';

async function readEvents(response, onFrame) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const events = [];
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = frame.match(/^event: (.+)$/m)?.[1];
      if (!event) continue;
      const id = Number(frame.match(/^id: (\d+)$/m)?.[1] || 0);
      const data = [...frame.matchAll(/^data: (.*)$/gm)].map(match => match[1]).join('\n');
      const entry = { id, event, data };
      events.push(entry);
      await onFrame?.(entry);
    }
  }
  return events;
}

test('streaming steering aborts a partially delivered answer and replays one corrected completion', { timeout: 10000 }, async t => {
  const db = testD1(new URL('../migrations/', import.meta.url));
  t.after(db.close);
  db.sqlite.exec("INSERT INTO agent_conversation (id,user_id,title,status) VALUES (7,42,'test','ready')");
  const repository = new D1AgentRunMapper(db.binding);
  const service = new AgentRunService(repository, {
    async candidates() {
      return { managed: true, endpoints: [{ providerId: 1, baseUrl: 'https://models.example/v1',
        apiKey: 'test', model: 'test', apiStyle: 'RESPONSES' }] };
    },
  }, { async ensureAvailable() { return true; }, async chargeTokens() {} });
  const requests = [];
  let interrupted = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(init.body);
    const headers = { 'content-type': 'text/event-stream' };
    if (requests.length > 1) {
      return new Response('data: {"type":"response.output_text.delta","delta":"New answer"}\n\ndata: [DONE]\n\n', { headers });
    }
    // Keep the first upstream stream open until the actual execution monitor stops it.
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Old draft"}\n\n'));
        init.signal.addEventListener('abort', () => {
          interrupted = true;
          controller.error(init.signal.reason);
        }, { once: true });
      },
    }), { headers });
  });
  const tasks = [];
  const request = (path, body) => handleAgentRunRequest(
    new Request('https://app.test/api/agent/conversations/7/' + path, body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), service, async () => 42, { waitUntil: task => tasks.push(task) },
  );
  let runVersion, ack;
  const live = await readEvents(await request('messages/stream', { content: 'Write a short note' }), async frame => {
    if (frame.event === 'accepted') runVersion = JSON.parse(frame.data).runVersion;
    if (frame.event !== 'answer_delta' || frame.data !== 'Old draft') return;
    const response = await request('messages?steer=1', {
      instruction: 'Change the tone to formal', runVersion, clientTurnId: 'steering_stream_01',
    });
    assert.equal(response.status, 200);
    ack = (await response.json()).data;
  });
  await Promise.all(tasks);
  assert.equal(interrupted, true);
  assert.equal(ack.runVersion, runVersion);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /Change the tone to formal/);
  const replay = await readEvents(await request('events?runVersion=' + runVersion));
  for (const events of [live, replay]) {
    assert.deepEqual(events.filter(e => ['answer_delta', 'steering_applied', 'complete', 'error'].includes(e.event))
      .map(e => e.event === 'answer_delta' ? e.data : e.event), ['Old draft', 'steering_applied', 'New answer', 'complete']);
    const applied = JSON.parse(events.find(e => e.event === 'steering_applied').data);
    assert.equal(applied.messageId, ack.id);
    assert.equal(applied.updates[0].id, ack.id);
    assert.equal(applied.updates[0].content, 'Change the tone to formal');
  }
  const oldId = live.find(e => e.event === 'answer_delta').id;
  const resumed = await readEvents(await request('events?runVersion=' + runVersion + '&afterEventId=' + oldId));
  assert.deepEqual(resumed, replay.filter(e => e.id > oldId));
  assert.deepEqual((await repository.recentMessages(7)).map(row => row.content),
    ['Write a short note', 'Change the tone to formal', 'New answer']);
});
