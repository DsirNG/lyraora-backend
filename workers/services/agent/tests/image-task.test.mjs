import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentImageTaskService } from '../.test-build/services/agent-image-task-service.js';
import { DurableAgentImageTaskMapper } from '../.test-build/mappers/durable-agent-image-task-mapper.js';

function fixture(generate) {
  const values = new Map();
  const events = [];
  let status = 'running';
  let updatedAt = '2026-12-07T08:00:00.000Z';
  const storage = {
    async get(key) { return structuredClone(values.get(key)); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async setAlarm(time) { values.set('alarm', time); },
    async deleteAlarm() { values.delete('alarm'); },
  };
  const repository = {
    async isCancellationRequested() { return status !== 'running'; },
    async findOwnedConversation() { return { status, runVersion: 3, updatedAt }; },
    async appendEvent(_id, _version, type, data) { events.push({ id: events.length + 1, type, dataContent: JSON.stringify(data), data }); return events.length; },
    async listEventsAfter(_id, _version, afterId) { return events.filter(e => (e.id ?? 0) > afterId); },
    async finishTurn(_u, _c, _v, answer) { status = 'ready'; events.push({ id: events.length + 1, type: 'complete', answer }); },
    async failTurn() { status = 'failed'; events.push({ id: events.length + 1, type: 'error' }); },
  };
  return {
    storage, repository, values, events,
    status: () => status,
    touchLease: (iso) => { updatedAt = iso; },
    service: new AgentImageTaskService(storage, repository, { generateOne: generate, batchCount: () => 1 }),
  };
}
const task = { userId: 42, conversationId: 234, runVersion: 3, args: { prompt: 'dog' } };

test('persisted image task finishes without the originating HTTP request and duplicate start is harmless', async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return { title: 'dog', url: 'https://example.test/dog.png' }; });
  await f.service.start(task);
  const recreated = new AgentImageTaskService(f.storage, f.repository, { generateOne: async () => {
    calls++; return { title: 'dog', url: 'https://example.test/dog.png' };
  }, batchCount: () => 1 });
  await recreated.alarm();
  await recreated.start(task);
  await recreated.alarm();
  assert.equal(calls, 1);
  assert.equal(f.status(), 'ready');
  assert.equal(f.values.has('alarm'), false);
  assert.ok(f.events.some(e => e.type === 'tool_result'));
});

test('stop during generation discards late results without resuming the task', async () => {
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const f = fixture(async () => pending);
  await f.service.start(task);
  const work = f.service.alarm();
  while (!f.events.some(e => e.type === 'tool_start')) await new Promise(r => setImmediate(r));
  f.repository.isCancellationRequested = async () => true;
  resolve({ title: 'late dog', url: 'https://example.test/late.png' });
  await work;
  assert.equal(f.events.some(e => ['tool_result', 'complete', 'error'].includes(e.type)), false);
  assert.equal(f.values.get('task').done, true);
  assert.equal(f.values.has('alarm'), false);
});

test('alarm retry after an interrupted provider call fails durably without charging for another generation', async () => {
  const f = fixture(async () => { throw new Error('must not generate twice'); });
  await f.service.start(task);
  await f.storage.put('task', { ...task, started: true, done: false });
  await f.service.alarm();
  assert.equal(f.status(), 'failed');
  assert.deepEqual(f.events.map(e => e.type), ['error']);
});

test('provider failure clears the running state and publishes terminal failure', async () => {
  const f = fixture(async () => { throw new Error('provider unavailable'); });
  await f.service.start(task);
  await f.service.alarm();
  assert.equal(f.status(), 'failed');
  assert.deepEqual(f.events.slice(-2).map(e => e.type), ['tool_error', 'error']);
  assert.equal(f.values.has('alarm'), false);
});

test('deferTurnCompletion records tool_result and clears alarm without scheduling any timeout auto-completion', async () => {
  const journaled = [];
  const f = fixture(async () => ({ title: 'cover', url: 'https://example.test/cover.png' }));
  f.repository.startToolInvocation = async (entry) => { journaled.push({ phase: 'start', ...entry }); };
  f.repository.finishToolInvocation = async (entry) => { journaled.push({ phase: 'finish', ...entry }); };

  await f.service.start({ ...task, invocationId: 'inv-cover', deferTurnCompletion: true });
  await f.service.alarm();
  assert.equal(f.status(), 'running');
  assert.equal(f.events.find(e => e.type === 'tool_result').data.invocationId, 'inv-cover');
  assert.equal(f.events.some(e => e.type === 'complete'), false);
  assert.equal(f.values.get('task').done, true);
  assert.equal(f.values.has('alarm'), false);
  assert.equal(journaled.length, 2);
  assert.equal(journaled[0].phase, 'start');
  assert.equal(journaled[1].status, 'SUCCEEDED');

  // Re-invoking alarm later must be a no-op and never close the turn as ready on timeout.
  await f.service.alarm();
  assert.equal(f.status(), 'running');
  assert.equal(f.events.some(e => e.type === 'complete'), false);
});

test('deferTurnCompletion failure explicitly fails the turn and journals FAILED status', async () => {
  const journaled = [];
  const f = fixture(async () => { throw new Error('provider error'); });
  f.repository.finishToolInvocation = async (entry) => { journaled.push(entry); };

  await f.service.start({ ...task, invocationId: 'inv-fail', deferTurnCompletion: true });
  await f.service.alarm();
  assert.equal(f.status(), 'failed');
  assert.equal(f.events.some(e => e.type === 'complete'), false);
  assert.deepEqual(f.events.slice(-2).map(e => e.type), ['tool_error', 'error']);
  assert.equal(f.values.has('alarm'), false);
  assert.equal(journaled.at(-1)?.status, 'FAILED');
});

test('deferTurnCompletion with allowRecoverableFailure emits recoverable tool_result and keeps sibling turn running', async () => {
  const journaled = [];
  const f = fixture(async () => { throw new Error('storage busy'); });
  f.repository.finishToolInvocation = async (entry) => { journaled.push(entry); };

  await f.service.start({
    ...task,
    invocationId: 'inv-recov',
    deferTurnCompletion: true,
    allowRecoverableFailure: true,
  });
  await f.service.alarm();
  assert.equal(f.status(), 'running');
  assert.equal(f.events.some(e => e.type === 'error' || e.type === 'complete'), false);
  assert.deepEqual(f.events.slice(-2).map(e => e.type), ['tool_error', 'tool_result']);
  const toolResult = f.events.at(-1).data;
  assert.equal(toolResult.invocationId, 'inv-recov');
  assert.equal(toolResult.result.ok, false);
  assert.equal(toolResult.result.recoverable, true);
  assert.equal(journaled.at(-1)?.status, 'FAILED');
});

test('DurableAgentImageTaskMapper isolates multiple image invocations in the same turn', async () => {
  const ids = [];
  const mapper = new DurableAgentImageTaskMapper({
    idFromName(name) { ids.push(name); return name; },
    get() { return { async fetch() { return new Response(null, { status: 202 }); } }; },
  });
  await mapper.start({ ...task, invocationId: 'call-1', deferTurnCompletion: true });
  await mapper.start({ ...task, invocationId: 'call-2', deferTurnCompletion: true });
  assert.deepEqual(ids, ['image-234-3-call-1', 'image-234-3-call-2']);
});

test('AgentImageTaskService executes image_edit durably and records request payload in tool_start', async () => {
  const journaled = [];
  let editedInput = null;
  const f = fixture(async () => { throw new Error('generateOne must not run for image_edit'); });
  f.repository.startToolInvocation = async (entry) => { journaled.push({ phase: 'start', ...entry }); };
  f.repository.finishToolInvocation = async (entry) => { journaled.push({ phase: 'finish', ...entry }); };
  const editService = new AgentImageTaskService(f.storage, f.repository, {
    batchCount: () => { throw new Error('batchCount must not run for image_edit'); },
    generateOne: async () => { throw new Error('generateOne must not run'); },
    edit: async (_u, _c, _v, input) => {
      editedInput = input;
      return {
        ok: true,
        assetId: 334,
        title: '编辑后的图片',
        url: 'https://example.test/edit-334.png',
        upstreamRequest: { route: '/images/edits', model: 'gpt-image-2.5-flare', sourceAssetId: 324, prompt: input.prompt },
        upstreamResponse: { status: 'success', model: 'gpt-image-2.5-flare', size: '1086x1448' },
      };
    },
  });

  const editArgs = { image_source: 'asset_id', asset_id: 324, prompt: '添加第二集剧情留白文字' };
  await editService.start({
    userId: 42,
    conversationId: 234,
    runVersion: 3,
    tool: 'image_edit',
    invocationId: 'inv-edit-1',
    imageAssetId: 324,
    args: editArgs,
    deferTurnCompletion: true,
  });
  await editService.alarm();

  assert.deepEqual(editedInput, { imageAssetId: 324, prompt: '添加第二集剧情留白文字' });
  const startEvent = f.events.find((e) => e.type === 'tool_start');
  assert.equal(startEvent.data.tool, 'image_edit');
  assert.deepEqual(startEvent.data.request, editArgs);
  const resultEvent = f.events.find((e) => e.type === 'tool_result');
  assert.equal(resultEvent.data.tool, 'image_edit');
  assert.equal(resultEvent.data.result.assetId, 334);
  assert.equal(journaled[0].toolName, 'image_edit');
  assert.equal(journaled[1].toolName, 'image_edit');
  assert.equal(journaled[1].status, 'SUCCEEDED');
});

test('partial image batch reports only saved outcomes, not the number of attempts',async()=>{
  const f=fixture();let i=0;
  const service=new AgentImageTaskService(f.storage,f.repository,{batchCount:()=>2,async generateOne(){
    if(i++)throw Error('failed');return {assetId:1,url:'https://example.test/a.png'};
  }});
  await service.start(task);await service.alarm();await service.alarm();
  const steps=f.events.filter(e=>e.type==='tool_progress').map(e=>e.data);
  assert.equal(steps[1].completedCount,1);
  assert.equal(steps.at(-1).completedCount,1);
  assert.equal(steps.at(-1).stage,'partial');
  assert.equal(steps.at(-1).progress,50);
});

test('estimated image progress is bounded, monotone and never replaces the final receipt', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const f = fixture(async () => {
    for (let i = 0; i < 300; i++) t.mock.timers.tick(1000);
    return { assetId: 1, url: 'https://example.test/a.png' };
  });
  await f.service.start(task);
  await f.service.alarm();
  const steps = f.events.filter(e => e.type === 'tool_progress').map(e => e.data);
  const estimates = steps.filter(s => s.stage === 'generating').map(s => s.progress);
  assert.equal(estimates[0], 0);
  assert.ok(estimates.length > 1 && estimates.length <= 25);
  assert.ok(estimates.every((v, i) => v < 100 && (!i || v > estimates[i - 1])));
  assert.equal(steps.at(-1).progress, 100);
  assert.equal(steps.at(-1).completedCount, 1);
  t.diagnostic(`5 min image: ${steps.length} progress events including start and final`);
});
