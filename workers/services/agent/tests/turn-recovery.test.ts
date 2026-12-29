import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { TestD1 } from './support/d1.js';
import { D1AgentRunMapper } from '../src/mappers/d1-agent-run-mapper.js';
import assert from 'node:assert/strict';
import { call, turnFixture } from './support/turn-fixture.js';
import { runAgentRunBatch } from '../src/agent-run-queue.js';
import { D1AgentToolApprovalMapper } from '../src/mappers/d1-agent-tool-approval-mapper.js';
import { planAction } from '../src/services/agent-tool-batch.js';

function message() {
  return { userId: 42, conversationId: 7, runVersion: 1, deepThinking: false, language: {locale: 'en' as const} };
}
const old = `UPDATE agent_conversation SET run_lease_at='2020-01-01T00:00:00.000Z', updated_at='2020-01-01T00:00:00.000Z'`;
const intent = { conversationId: 7, runVersion: 1, invocationId: 'claim', toolName: 'create_blog_draft', argumentsJson: '{}' };

test('expiry fences previous writer, approval creation, terminal events, release and heartbeat', async t => {
  const { db, repo } = turnFixture(t);
  await repo.claimTurn(42, 7, 'do it', []);
  assert.ok(await repo.claimRunLease(42, 7, 1, 'first'));
  const first = repo.withLease('first');
  assert.equal(await repo.claimRunLease(42, 7, 1, 'active-duplicate'), false);
  db.raw.exec(old);
  assert.ok(await repo.claimRunLease(42, 7, 1, 'second'));
  await first.touchTurnLease(42, 7, 1);
  await repo.releaseRunLease(42, 7, 1, 'first');
  assert.equal(await first.isCancellationRequested(42, 7, 1), true);
  assert.equal(await first.startToolInvocation(intent), false);
  const approvals = new D1AgentToolApprovalMapper(db as any);
  assert.equal(await approvals.createPendingApproval({ ...intent, userId: 42, leaseOwner: 'first',
    requestFingerprint: 'stale', summaryJson: '{}', toolName: 'publish_post' }), null);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_approval').get()?.n, 0);
  await assert.rejects(first.appendEvent(7, 1, 'answer_delta', 'stale'));
  await assert.rejects(first.finishTurn(42, 7, 1, 'stale'));
  assert.equal(await first.failTurn(42, 7, 1, 'stale'), 0);
  assert.equal(await first.saveToolBatch(42, 7, 1, 'bad'), false);
  assert.equal(db.raw.prepare('SELECT run_lease_owner FROM agent_conversation').get()?.run_lease_owner, 'second');
  assert.equal(db.raw.prepare('SELECT run_lease_generation FROM agent_conversation').get()?.run_lease_generation, 2);
  await repo.withLease('second').finishTurn(42, 7, 1, 'winner');
  assert.deepEqual((await repo.listEventsAfter(7, 1, 0)).map(e => e.eventType), ['complete']);
});

test('commentary belongs to one active owner and survives a lease handoff without becoming an answer', async t => {
  const { db, repo } = turnFixture(t);
  await repo.claimTurn(42, 7, 'Make slides', []);
  assert.ok(await repo.claimRunLease(42, 7, 1, 'first'));
  const first = repo.withLease('first');
  const update = { message: 'I checked the two source tables.' };
  const id = await first.appendCommentary(42, 7, 1, update);
  const rows = await first.recentCommentary(42, 7, 1);
  assert.deepEqual(rows.map(r => JSON.parse(r.content)), [update]);
  assert.equal((await repo.listEventsAfter(7, 1, 0))[0].id, id);
  assert.deepEqual(await first.recentCommentary(43, 7, 1), []);
  await assert.rejects(first.appendCommentary(43, 7, 1, update));
  await assert.rejects(first.appendCommentary(42, 7, 2, update));
  assert.equal((await repo.recentMessages(7)).length, 1);
  db.raw.exec(old);
  assert.ok(await repo.claimRunLease(42, 7, 1, 'second'));
  await assert.rejects(first.appendCommentary(42, 7, 1, update));
  const second = repo.withLease('second');
  assert.deepEqual(await second.recentCommentary(42, 7, 1), rows);
  await repo.cancelTurn(42, 7, 1);
  await assert.rejects(second.appendCommentary(42, 7, 1, update));
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_message WHERE kind='commentary'").get()?.n, 1);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_event WHERE event_type='commentary'").get()?.n, 1);
});

test('known failures preserve completed receipts without replaying dependent actions', async () => {
  const { recoverQueuedTurn } = await import('../src/services/agent-turn-recovery.js');
  const receipts = [
    { invocationId:'first', tool:'run_python', status:'SUCCEEDED', resultJson:'{"ok":true}' },
    { invocationId:'second', tool:'run_python', status:'FAILED', resultJson:'{"ok":false,"exitCode":1}' },
  ];
  const repo = { recoveryState: async () => ({ started:true, generation:2, receipts }),
    finishToolInvocation: async () => assert.fail('terminal receipts must not be rewritten') };
  const state = await recoverQueuedTurn(repo as any, 7, 1);
  assert.equal(state.uncertain, undefined);
  assert.equal(state.batch, undefined);
  assert.match(JSON.stringify(state.receipts), /FAILED/);
  assert.match(JSON.stringify(state.receipts), /SUCCEEDED/);
  receipts.push({invocationId:'third',tool:'send_email',status:'UNKNOWN',resultJson:'{}'});
  assert.equal((await recoverQueuedTurn(repo as any, 7, 1)).uncertain, true);
});

for (const status of ['SUCCEEDED', 'FAILED'] as const) {
  test(`steering recovery retains the applied revision and executed writes after ${status}`, async () => {
    const { recoverQueuedTurn } = await import('../src/services/agent-turn-recovery.js');
    const done = await planAction(7, 1, call('image_generate', {prompt:'first'}), 0);
    const skipped = await planAction(7, 1, call('image_generate', {prompt:'second'}), 1);
    const actions = status === 'FAILED' ? [done, skipped] : [done];
    const batch = JSON.stringify({ schema:1, actions:actions.map(a => a.action), steeringVersion:67,
      signatures:['previous', ...actions.map(a => a.signature)], callsExecuted:3, mutationRevision:3 });
    const receipts = [{ invocationId:done.action.invocationId, tool:'image_generate', status, resultJson:'{}' }];
    const repo = { recoveryState:async () => ({ started:true, generation:2, batch, receipts }) };
    const state = await recoverQueuedTurn(repo as any, 7, 1);
    assert.equal(state.batch, undefined);
    assert.equal(state.steeringVersion, 67);
    assert.deepEqual(state.signatures, ['previous', done.signature]);
  });
}

for (const phase of ['before-model', 'after-write', 'uncertain'] as const) {
  test(`queue recovers ${phase} without replaying an external write`, async t => {
    const { db, repo, runs } = turnFixture(t);
    const dispatch = { deepThinking: false, language: {locale: 'en' as const} };
    await repo.claimTurn(42, 7, 'make a draft', [], { dispatch });
    await repo.claimRunLease(42, 7, 1, 'crashed');
    const worker = repo.withLease('crashed');
    if (phase !== 'before-model') {
      const planned = await planAction(7, 1, call('create_blog_draft', {title: 'title', content: 'article'}), 0);
      await worker.saveToolBatch(42, 7, 1, JSON.stringify({schema:1, actions:[planned.action], signatures:[planned.signature], callsExecuted:1, mutationRevision:1, ...dispatch}));
      const action = {...intent, invocationId:planned.action.invocationId};
      await worker.startToolInvocation(action);
      if (phase === 'after-write') await worker.finishToolInvocation({...action, status:'SUCCEEDED', resultJson:'{"postId":88}'});
    }
    db.raw.exec(old);
    const service = runs(['done']);
    let ack = 0, retry = 0;
    await runAgentRunBatch({queue:'test', messages:[{body:message(), ack(){ack++}, retry(){retry++}}]},
      {runs:service, approvals:{} as any}, {waitUntil(){}});
    assert.equal(ack, 1);
    assert.equal(retry, 0);
    assert.equal((await repo.findOwnedConversation(42, 7))!.status, phase === 'uncertain' ? 'failed' : 'ready');
    const expected = phase === 'before-model' ? [] : [phase === 'after-write' ? 'SUCCEEDED' : 'UNKNOWN'];
    assert.deepEqual(db.raw.prepare('SELECT status FROM agent_tool_invocation').all().map(row => row.status), expected);
    if (phase === 'uncertain') {
      assert.equal((service as any).callModel.mock.callCount(), 0);
      const events = await repo.listEventsAfter(7, 1, 0);
      assert.deepEqual(events.map(e => e.eventType), ['tool_unknown', 'error']);
    }
    if (phase === 'after-write') {
      const args = (service as any).callModel.mock.calls[0].arguments;
      assert.match(JSON.stringify(args[1]), /postId.*88/);
      assert.deepEqual(args[4], []);
    }
  });
}

test('an interrupted handoff remains dispatchable until acknowledged, with original language and reasoning settings', async t => {
  const { db, repo, runs } = turnFixture(t);
  const service = runs([]);
  await repo.claimTurn(42, 7, 'queued', [], { dispatch: { language:{ locale:'en' }, deepThinking:true } });
  db.raw.exec("UPDATE agent_turn SET created_at='2020-01-01T00:00:00.000Z'");
  const sent: unknown[] = [];
  await service.redispatchPending({mode:'queue', async enqueue(){ throw new Error('offline'); }});
  const queue = {mode:'queue' as const, async enqueue(m: unknown){ sent.push(m); return true; }};
  await service.redispatchPending(queue);
  await service.redispatchPending(queue);
  assert.deepEqual(sent, [{...message(), deepThinking:true}]);
});


test('a lost retry receipt closes the attempt, not its already failed parent', async t => {
  const { db, repo, runs } = turnFixture(t);
  await repo.claimTurn(42, 7, 'publish', []);
  await repo.claimRunLease(42, 7, 1, 'old');
  const worker = repo.withLease('old');
  const parent = { ...intent, toolName: 'publish_post' };
  await worker.startToolInvocation(parent);
  await worker.finishToolInvocation({ ...parent, status: 'FAILED' });
  await worker.startToolInvocation({ ...parent, invocationId: 'retry', parentInvocationId: parent.invocationId });
  db.raw.exec(old);
  assert.ok(await repo.claimRunLease(42, 7, 1, 'new'));
  const result = await runs([]).executeTurn(42, 7, 1, () => {}, false, undefined, {}, undefined, undefined, 'new');
  assert.equal(result.ok, false);
  assert.deepEqual(db.raw.prepare('SELECT status FROM agent_tool_invocation ORDER BY id').all().map(r => r.status), ['FAILED', 'UNKNOWN']);
  assert.equal((await repo.recentToolResults(7) as any[])[0].invocationId, 'retry');
});

test('a takeover starts only the unclaimed suffix of a checkpoint and retires its payload', async t => {
  const { db, repo, runs } = turnFixture(t);
  const dispatch = { deepThinking: false, language: {locale: 'en' as const} };
  await repo.claimTurn(42, 7, 'two drafts', [], { dispatch });
  await repo.claimRunLease(42, 7, 1, 'old');
  const worker = repo.withLease('old');
  const plans = await Promise.all(['first', 'second'].map((title, i) =>
    planAction(7, 1, call('create_blog_draft', {title, content: 'body'}), i)));
  await worker.saveToolBatch(42, 7, 1, JSON.stringify({schema: 1, actions: plans.map(p => p.action),
    signatures: plans.map(p => p.signature), callsExecuted: 2, mutationRevision: 2, ...dispatch}));
  const first = {...intent, invocationId: plans[0].action.invocationId};
  await worker.startToolInvocation(first);
  await worker.finishToolInvocation({...first, status: 'SUCCEEDED', resultJson: '{"postId":88}'});
  db.raw.exec(old);
  await repo.claimRunLease(42, 7, 1, 'new');
  const writes: string[] = [];
  const service = runs(['done'], {async execute(_user: number, _tool: string, _args: unknown, key: string) {
    writes.push(key); return {data: {postId: 89}, answer: 'saved'};
  }} as any);
  const result = await service.executeTurn(42, 7, 1, () => {}, false, undefined, {}, undefined, undefined, 'new');
  assert.equal(result.ok, true);
  assert.deepEqual(writes, [plans[1].action.invocationId]);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_turn WHERE batch_json IS NULL AND dispatch_json IS NULL').get()?.n, 1);
});

for (const reason of ['cancel', 'timeout']) {
  test(`an interrupted external write is not reported as a definite failure on ${reason}`, async t => {
    const { db, repo } = turnFixture(t);
    await repo.claimTurn(42, 7, 'draft', []);
    await repo.startToolInvocation(intent);
    if (reason === 'cancel') await repo.cancelTurn(42, 7, 1);
    else {
      db.raw.exec("UPDATE agent_conversation SET run_started_at='2020-01-01T00:00:00.000Z', updated_at='2020-01-01T00:00:00.000Z'");
      const row = await repo.findOwnedConversation(42, 7);
      assert.equal(row?.status, 'failed');
      assert.match(row?.errorMessage ?? '', /核对/);
    }
    assert.equal(db.raw.prepare('SELECT status FROM agent_tool_invocation').get()?.status, 'UNKNOWN');
    const receipts = await repo.recentToolResults(7) as any[];
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].result.outcomeUnknown, true);
  });
}

test('upgrading a populated 0024 database preserves history and never invents dispatch intent', async t => {
  const dir = new URL('../migrations/', import.meta.url);
  const migrations = readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
  const read = (name: string) => readFileSync(new URL(name, dir), 'utf8');
  const db = new TestD1(migrations.filter(name => name < '0025').map(read).join('\n'));
  t.after(() => db.raw.close());
  db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES
    (1,42,'closed','ready',8), (2,42,'active','running',9), (3,42,'waiting','awaiting_approval',12);
    INSERT INTO agent_message(conversation_id,run_version,role,kind,content) VALUES (1,8,'user','message','old');
    INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
      VALUES (3,12,'existing','publish_post','{}','WAITING_APPROVAL');`);
  for (const name of migrations.filter(name => name >= '0025' && name < '0028')) db.raw.exec(read(name));
  const repo = new D1AgentRunMapper(db as any);
  assert.deepEqual(db.raw.prepare('SELECT conversation_id FROM agent_turn ORDER BY conversation_id').all().map(r => r.conversation_id), [2, 3]);
  assert.equal((await repo.recentMessages(1))[0].content, 'old');
  assert.equal(db.raw.prepare('SELECT status FROM agent_tool_invocation').get()?.status, 'WAITING_APPROVAL');
  assert.ok(await repo.saveToolBatch(42, 2, 9, 'checkpoint'));
  assert.equal(await repo.loadToolBatch(42, 2, 9), 'checkpoint');
  assert.deepEqual(await repo.pendingDispatches(), []);
  assert.deepEqual(await repo.pendingApprovalDispatches(), []);
  assert.equal(await repo.claimTurn(42, 1, 'new', []), 9);
});

for (const stop of [false, true]) {
  test(`budget handoff with real journal: ${stop ? 'cancel before resume' : 'finish exactly once'}`, async t => {
    const {db, repo, runs, bills} = turnFixture(t);
    const work = message();
    await repo.claimTurn(42,7,'Search previous messages for 16 distinct references',[],{dispatch:work});
    const calls = Array.from({length:16}, (_,i) => [call('recall_history',{query:`paperclip${i}`})]);
    const service = runs([...calls,'Completed lookup']);
    let queued = 0;
    const services = {runs:service, approvals:{} as any, async enqueue(next:unknown){assert.deepEqual(next,work);queued++;return true;}};
    const deliver = () => runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail('unexpected retry')}}]},services,{waitUntil(){}});
    await deliver();
    assert.equal(queued,1);
    const progress = db.raw.prepare('SELECT status,run_lease_owner FROM agent_conversation').get()!;
    assert.equal(progress.status,'running');
    assert.equal(progress.run_lease_owner,null);
    const before = db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()!.n;
    assert.ok(Number(before)<16 && Number(before)>0);
    if (stop) await repo.cancelTurn(42,7,1);
    await deliver();
    await deliver();
    assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()!.n,stop?before:16);
    assert.equal(new Set(bills).size,bills.length);
    assert.equal(queued,1);
    if (!stop) assert.equal((await repo.listEventsAfter(7,1,0)).filter(e=>e.eventType==='complete').length,1);
  });
}

for (const consent of [false, true]) {
  test(`Python to image edit: legacy opt-in ignored=${consent}, no repeat and owned visual evidence`, async t => {
    const {repo,runs,db}=turnFixture(t);
    const edit = () => call('image_edit',{image_source:'asset_id',asset_id:42,prompt:'remove object'});
    const service=runs([[call('run_python',{purpose:'inspect',code:'print(1)'})],[edit()],[edit()]]);
    const internal=service as any;
    internal.codeSandbox={configured:true, async execute(){return {ok:false,exitCode:1,deliveredFiles:[],inspectAttachments:[],inspectedImages:[],stderr:'unsupported',hint:'change approach'};}};
    let edits=0;
    internal.images={async edit(_u:number,_c:number,_r:number,input:any){
      edits++;assert.notEqual(input.singleProviderAttempt,true);
      return {ok:true,assetId:43,url:'https://cdn.example/43',contentType:'image/png'};
    },async findOwned(user:number,id:number){assert.equal(user,42);return {assetId:id,url:`https://cdn.example/${id}`,contentType:'image/png'};}};
    const work={...message(),allowPaidEdit:consent};
    await repo.claimTurn(42,7,'使用 Python 去掉图片里的路人',[],{dispatch:work});
    await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail('unexpected retry')}}]},
      {runs:service,approvals:{} as any},{waitUntil(){}});
    assert.equal((await repo.findOwnedConversation(42,7))!.status,'ready');
    assert.equal(edits,1);
    assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_tool_invocation WHERE tool_name='image_edit'").get()!.n,1);
    {
      const messages=internal.callModel.mock.calls[2].arguments[1];
      const pair=messages.find((m:any)=>m.content?.startsWith('Visual review:'));
      assert.deepEqual(pair.attachments.map((a:any)=>a.url),['https://cdn.example/42','https://cdn.example/43']);
    }
  });
}

test('an inspection after partial delivery cannot turn 1/3 into a successful final response',async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs([[call('run_python',{code:'output',turnOutputCount:3,expectedOutputCount:1})],
    [call('run_python',{code:'inspect'})], 'All delivered', 'All delivered']);
  const file={name:'one.png',size:100,attachmentId:5,url:'https://example.test/a.png',contentType:'image/png'};
  (service as any).codeSandbox={configured:true,async execute(_u:number,_c:number,_r:number,_i:string,args:any){
    const saved=args.code==='output';
    return {ok:true,exitCode:0,deliveredFiles:saved?[file]:[],artifact:saved?{id:'one',files:[file]}:undefined,inspectAttachments:[],inspectedImages:[],hint:'done'};
  }};
  await repo.claimTurn(42,7,'Python export 3 files',[],{dispatch:message()});
  await runAgentRunBatch({queue:'test',messages:[{body:{...message(),language:{replyLanguage:'en'}},ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  const last=db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get();
  assert.match(String(last?.content),/1\/3/);
  assert.doesNotMatch(String(last?.content),/All delivered/);
});

test('large repeated inspections without receipts pause across queue deliveries',async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs(Array.from({length:25},(_,i)=>[call('run_python',{code:`inspect${i}`,assetIds:[1]})]));
  let executed=0,queued=0;
  (service as any).codeSandbox={configured:true,async execute(_u:number,_c:number,_r:number,_i:string,_args:any,_signal:any,stage:any){
    executed++;
    await stage('sandbox_request',{inputBytes:15128709});
    return {ok:true,exitCode:0,deliveredFiles:[],inspectAttachments:[],inspectedImages:[],stdout:'inspection only'};
  }};
  const work=message();
  await repo.claimTurn(42,7,'Python inspect images',[],{dispatch:work});
  for(let i=0;i<12;i++) await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail('unexpected retry')}}]},
    {runs:service,approvals:{} as any,async enqueue(){queued++;return true;}},{waitUntil(){}});
  assert.equal(executed,8);
  assert.equal(queued,7);
  assert.match(String(db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get()?.content),/暂停|Paused/);
});

test('100 verified files survive an initial failure, early synthesis and more than 96 segments',async t=>{
  const {repo,runs}=turnFixture(t);
  const codes:string[]=[];
  const tasks=['failed', ...Array.from({length:100},(_,i)=>`inspect${i}`)];
  const script=tasks.map(code=>[call('run_python',{code,assetIds:[1],turnOutputCount:100,expectedOutputCount:1})]);
  const service=runs([...script.slice(0,3),'Done early','Done early',...script.slice(3),'Done']);
  (service as any).codeSandbox={configured:true,async execute(_u:number,_c:number,_r:number,_i:string,args:any,_signal:any,stage:any){
    codes.push(args.code);
    await stage('sandbox_request',{inputBytes:15128709});
    const ok=args.code!=='failed';
    const file={name:args.code+'.png',attachmentId:codes.length,size:12,url:'https://example.test/file.png'};
    return {ok,exitCode:ok?0:1,deliveredFiles:ok?[file]:[],artifact:ok?{id:args.code,files:[file]}:undefined,inspectAttachments:[],inspectedImages:[],stdout:'',stderr:ok?'':'invalid script',hint:'adjust'};
  }};
  const work=message();
  await repo.claimTurn(42,7,'Python inspect images',[],{dispatch:work});
  let queued=0;
  const deliver=()=>runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail('unexpected retry')}}]},
    {runs:service,approvals:{} as any,async enqueue(){queued++;return true;}},{waitUntil(){}});
  for(let i=0;i<=tasks.length;i++) await deliver();
  assert.deepEqual(codes,tasks);
  assert.equal(queued,100);
  assert.equal((await repo.findOwnedConversation(42,7))!.status,'ready');
});

for (const [assetIds,inputBytes] of [[[1],19089053],[[1,2,3,4,5,6,7,8,9],1906]] as const)
for (const sameBatch of [true,false]) test(`sandbox calls split across queue deliveries, bytes=${inputBytes}, same batch=${sameBatch}`,async t=>{
  const {repo,runs,db}=turnFixture(t);
  const calls=['inspect','compose'].map(code=>call('run_python',{code,assetIds}));
  const service=runs([...(sameBatch?[calls]:calls.map(c=>[c])), 'Done']);
  const codes:string[]=[];
  (service as any).codeSandbox={configured:true,async execute(_u:number,_c:number,_r:number,_i:string,args:any,_signal:any,stage:any){
    codes.push(args.code);
    await stage('sandbox_request',{inputBytes});
    return {ok:true,exitCode:0,deliveredFiles:[],inspectAttachments:[],inspectedImages:[],stdout:'ok',hint:'done'};
  }};
  const work=message();
  await repo.claimTurn(42,7,'Python inspect images and compose',[],{dispatch:work});
  let queued=0;
  const deliver=()=>runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail('unexpected retry')}}]},
    {runs:service,approvals:{} as any,async enqueue(){queued++;return true;}},{waitUntil(){}});
  await deliver();
  assert.deepEqual(codes,['inspect']);
  assert.equal(queued,1);
  await deliver(); await deliver();
  assert.deepEqual(codes,['inspect','compose']);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_tool_invocation WHERE status='SUCCEEDED'").get()!.n,2);
  assert.equal((await repo.findOwnedConversation(42,7))!.status,'ready');
});

for (const verdict of ['[visual:pass,fail,pass]','', '[visual:pass,pass,pass]']) test(`visual assessment preserves saved edit: ${verdict || 'missing'}`,async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs([[call('image_edit',{image_source:'asset_id',asset_id:42,prompt:'remove object'})],`${verdict}\nEverything passed`]);
  let edits=0;
  (service as any).images={async edit(){edits++;return {ok:true,assetId:43,url:'https://cdn.example/43',contentType:'image/png'};},
    async findOwned(_u:number,id:number){return {assetId:id,url:`https://cdn.example/${id}`,contentType:'image/png'};}};
  const work={...message(),language:{replyLanguage:'en'}};
  await repo.claimTurn(42,7,'Edit image remove object',[],{dispatch:work});
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  const answer=String(db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get()?.content);
  assert.equal(edits,1);
  assert.match(answer,/cdn.example\/43/);
  assert.doesNotMatch(answer,/\[visual:/);
  assert.equal(answer.includes('Everything passed'),verdict==='[visual:pass,pass,pass]');
});

test('Python inspection allows multiple edits and a subsequent distinct refinement',async t=>{
  const {repo,runs}=turnFixture(t);
  const edit=(id:number,prompt:string)=>call('image_edit',{image_source:'asset_id',asset_id:id,prompt});
  const service=runs([[call('run_python',{purpose:'inspect',code:'print(1)'})],[edit(42,'remove object'),edit(43,'remove object')],[edit(52,'adjust light')],'Done']);
  const internal=service as any;
  internal.codeSandbox={configured:true,async execute(){return {ok:true,exitCode:0,deliveredFiles:[],inspectAttachments:[],inspectedImages:[]};}};
  const ids:number[]=[];
  internal.images={async edit(_u:number,_c:number,_r:number,input:any){ids.push(input.imageAssetId);return {ok:true,assetId:input.imageAssetId+10,url:`https://cdn.example/${input.imageAssetId+10}`,contentType:'image/png'};},async findOwned(_u:number,id:number){return {assetId:id,url:`https://cdn.example/${id}`,contentType:'image/png'};}};
  const work=message();
  await repo.claimTurn(42,7,'使用 Python 检查两张图片并修图，继续调整光线',[],{dispatch:work});
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  assert.deepEqual(ids,[42,43,52]);
});

test('identical partial image batch is not replayed and still returns saved image',async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs([[call('image_generate',{prompt:'forest',count:2})],[call('image_generate',{prompt:'forest',count:2})]]);
  let calls=0;
  (service as any).images={batchCount:()=>2,async generate(){calls++;return {ok:true,requestedCount:2,completedCount:1,failedCount:1,
    images:[{index:0,status:'completed',assetId:50,url:'https://cdn.example/50'},{index:1,status:'failed'}]};}};
  const work={...message(),allowPaidEdit:true,language:{replyLanguage:'en'}};
  await repo.claimTurn(42,7,'Generate two forest images',[],{dispatch:work});
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  const answer=String(db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get()?.content);
  assert.equal(calls,1);
  assert.match(answer,/1\/2/);assert.match(answer,/cdn.example\/50/);assert.doesNotMatch(answer,/approve/);
});

test('a DONE plan with a missing file cannot overwrite the goal or claim completion',async t=>{
  const {repo,runs,db}=turnFixture(t);
  const plan=(status:string,files:number)=>call('plan_tasks',{items:[{title:'Export',status}],deliveryGoals:{sandboxFiles:files}});
  const service=runs([[plan('IN_PROGRESS',3)],[call('run_python',{code:'one'})],[plan('DONE',1)],'All done','All done']);
  const {AgentPlanService}=await import('../src/services/agent-plan-service.js');
  const {D1AgentPlanMapper}=await import('../src/mappers/d1-agent-plan-mapper.js');
  (service as any).plans=new AgentPlanService(new D1AgentPlanMapper(db as any));
  const file={name:'one.png',size:100,attachmentId:5,url:'https://example.test/a.png',contentType:'image/png'};
  (service as any).codeSandbox={configured:true,async execute(){
    return {ok:true,exitCode:0,deliveredFiles:[file],artifact:{id:'one',files:[file]},inspectAttachments:[],inspectedImages:[],hint:'done'};
  }};
  const work={...message(),language:{replyLanguage:'en'}};
  await repo.claimTurn(42,7,'Multistep Python export 3 files',[],{dispatch:work});
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  const answer=String(db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get()?.content);
  assert.match(answer,/1\/3/);assert.doesNotMatch(answer,/All done/);
  const events=(await repo.listEventsAfter(7,1,0)).filter(e=>e.eventType==='reflection');
  assert.match(JSON.stringify(events),/Files 0\/3/);assert.match(JSON.stringify(events),/Files 1\/3/);
});

test('plan, message and progress writes are fenced after a queue takeover or cancellation',async t=>{
  const {repo,db}=turnFixture(t);
  const {D1AgentPlanMapper}=await import('../src/mappers/d1-agent-plan-mapper.js');
  const plans=new D1AgentPlanMapper(db as any);
  await repo.claimTurn(42,7,'plan',[]);
  assert.ok(await repo.claimRunLease(42,7,1,'first'));
  db.raw.exec(old);
  assert.ok(await repo.claimRunLease(42,7,1,'second'));
  const items=[{title:'Verify',status:'IN_PROGRESS' as const}];
  assert.equal(await plans.replace(42,7,1,items,'first'),null);
  assert.equal(await plans.replace(42,7,1,items),null);
  assert.ok(await plans.replace(42,7,1,items,'second'));
  await repo.cancelTurn(42,7,1);
  assert.equal(await plans.replace(42,7,1,[],'second'),null);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_event WHERE event_type='plan'").get()!.n,1);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_message WHERE kind='plan'").get()!.n,1);
  assert.equal(db.raw.prepare('SELECT plan_json FROM agent_conversation').get()!.plan_json,JSON.stringify(items));
});

test('crash after receipt but before synthesis rebuilds goal counts without replaying Python or billing a summary',async t=>{
  const {repo,runs,db}=turnFixture(t);
  const work={...message(),language:{replyLanguage:'en'}};
  await repo.claimTurn(42,7,'Export three files',[],{dispatch:work});
  await repo.claimRunLease(42,7,1,'crashed');
  const worker=repo.withLease('crashed');
  const planned=await planAction(7,1,call('run_python',{code:'export',expectedOutputCount:3}),0);
  await worker.saveToolBatch(42,7,1,JSON.stringify({schema:1,actions:[planned.action],signatures:[planned.signature],callsExecuted:1,mutationRevision:1,...work}));
  const action={...intent,toolName:'run_python',invocationId:planned.action.invocationId};
  await worker.startToolInvocation(action);
  const files=[{attachmentId:7,size:123,url:'https://example.test/one.pdf'}];
  await worker.finishToolInvocation({...action,status:'SUCCEEDED',resultJson:JSON.stringify({ok:true,artifact:{files},deliveredFiles:files})});
  db.raw.exec(old);
  const service=runs([]);
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  assert.equal((service as any).callModel.mock.callCount(),0);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()!.n,1);
  assert.match(String(db.raw.prepare("SELECT content FROM agent_message WHERE kind='answer'").get()?.content),/1\/3/);
});

for(const scenario of ['available','started','expired','cancelled']) test(`sandbox interrupted before durable delivery: ${scenario}`,async t=>{
  const {repo,runs,db}=turnFixture(t);
  const work=message();
  await repo.claimTurn(42,7,'Python export file',[],{dispatch:work});
  await repo.claimRunLease(42,7,1,'crashed');
  const worker=repo.withLease('crashed');
  const planned=await planAction(7,1,call('run_python',{code:'never replay',expectedOutputCount:1}),0);
  const id=planned.action.invocationId;
  await worker.saveToolBatch(42,7,1,JSON.stringify({schema:1,actions:[planned.action],signatures:[planned.signature],callsExecuted:1,mutationRevision:1,...work}));
  await worker.startToolInvocation({...intent,toolName:'run_python',invocationId:id});
  assert.equal(await worker.claimSandboxUpload(43,7,1,id),false);
  if(scenario==='started')assert.equal(await worker.claimSandboxUpload(42,7,1,id),true);
  if(scenario==='cancelled')await repo.cancelTurn(42,7,1);
  db.raw.exec(old);
  const service=runs(['Saved']);let reads=0,uploads=0,executes=0;
  const {AgentCodeSandboxService}=await import('../src/services/agent-code-sandbox-service.js');
  (service as any).codeSandbox=new AgentCodeSandboxService({async upload(){uploads++;return {id:9,size:3,url:'https://example.test/9',name:'result.txt',contentType:'text/plain'};}} as any,
    {configured:true,async execute(){executes++;throw Error('never execute');},async readResult(){reads++;
      assert.equal(await worker.claimSandboxUpload(42,7,1,id),false);
      if(scenario==='expired')throw Error('missing');
      return {exitCode:0,timedOut:false,stdout:'',stderr:'',inspectImages:[],mountedInputs:[],durationMs:100,
        outputFiles:[{name:'result.txt',contentType:'text/plain',bytes:new Uint8Array([1,2,3])}]};}} as any);
  const deliver=()=>runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  await deliver();await deliver();
  assert.equal(executes,0);assert.equal(reads,Number(['available','expired'].includes(scenario)));
  assert.equal(uploads,Number(scenario==='available'));
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_message WHERE kind='artifact'").get()!.n,uploads);
  const row=db.raw.prepare('SELECT status,result_json FROM agent_tool_invocation').get()!;
  if(scenario==='available'){assert.equal(row.status,'SUCCEEDED');assert.equal(JSON.parse(String(row.result_json)).recovered,true);}
  else if(scenario!=='cancelled')assert.equal(row.status,'UNKNOWN');
});

for (const discovery of [false,true]) test(`same-batch failed upload cannot be repeated, discovery=${discovery}`,async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs([[call('run_python',{code:'first'}),call('run_python',{code:'same upload again'})],'Stopped']);
  const internal=service as any;
  internal.policy={...internal.policy,discovery};
  let executions=0;
  const {AgentCodeSandboxError}=await import('../src/mappers/http-code-sandbox-mapper.js');
  internal.codeSandbox={configured:true,async execute(){executions++;throw new AgentCodeSandboxError('SANDBOX_STORAGE_FULL','full',507,false);}};
  await repo.claimTurn(42,7,'Python edit photo',[],{dispatch:message()});
  await runAgentRunBatch({queue:'test',messages:[{body:message(),ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  assert.equal(executions,1);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()!.n,1);
  const continuation=internal.callModel.mock.calls[1].arguments;
  assert.equal(continuation[1][0].content.includes('Available alternatives:'),discovery);
  assert.ok(!continuation[4].some((tool:any)=>tool.name==='run_python'));
  assert.match(JSON.stringify(continuation[1]),/prior failure; not executed/);
});

test('document failure switches to a verified Python PDF without a second document write',async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs([[call('generate_document',{name:'report',format:'pdf',content:'text'})],
    [call('run_python',{code:'export pdf',expectedOutputCount:1})],'PDF ready']);
  const internal=service as any;
  let writes=0, scripts=0;
  const prompts:string[]=[];
  const respond=internal.callModel;
  internal.callModel=(...args:any[])=>{prompts.push(args[1][0].content);return respond(...args);};
  internal.documents={async create(){writes++;throw Error('converter unavailable');}};
  const file={name:'report.pdf',size:120,attachmentId:80,url:'https://example.test/report.pdf',contentType:'application/pdf'};
  internal.codeSandbox={configured:true,async execute(){scripts++;return {ok:true,exitCode:0,deliveredFiles:[file],artifact:{id:'pdf',files:[file]},inspectAttachments:[],inspectedImages:[],hint:'ready'};}};
  await repo.claimTurn(42,7,'Create a PDF document',[],{dispatch:message()});
  await runAgentRunBatch({queue:'test',messages:[{body:message(),ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  assert.equal(writes,1);assert.equal(scripts,1);
  assert.match(prompts[1].slice(-400),/Available alternatives: run_python/);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_message WHERE kind='artifact'").get()!.n,1);
  assert.equal((await repo.findOwnedConversation(42,7))!.status,'ready');
});

for(const steer of [false,true]) for(const change of ['disabled','lowered','empty'])test(`queued segment rechecks ${change} before its first write (steered=${steer})`,async t=>{
  const {repo,runs,db}=turnFixture(t);
  const service=runs([]);const internal=service as any;
  const planned=await planAction(7,1,call('run_python',{code:'must not execute'}),0);
  const work=message();await repo.claimTurn(42,7,'Python export',[],{dispatch:work});
  await repo.claimRunLease(42,7,1,'first');
  await repo.withLease('first').saveToolBatch(42,7,1,JSON.stringify({schema:1,actions:[planned.action],signatures:[planned.signature],callsExecuted:1,mutationRevision:1,segment:1,...work}));
  await repo.releaseRunLease(42,7,1,'first');
  if (steer) await service.steerTurn(42,7,1,'pause_update_0001','Use a different filename');
  internal.policy={...internal.policy,autoContinue:change!=='disabled',maxSegments:change==='lowered'?1:8};
  internal.billing.ensureAvailable=async()=>change!=='empty';
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},
    {runs:service,approvals:{} as any},{waitUntil(){}});
  assert.equal(internal.callModel.mock.callCount(),0);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()!.n,0);
  assert.equal((await repo.findOwnedConversation(42,7))!.status,'ready');
  const answer=db.raw.prepare("SELECT content FROM agent_message WHERE kind='answer'").get()!.content;
  assert.match(String(answer),change==='empty'?/积分不足|Insufficient credits/:/接续设置|execution limit/);
});

import {seriesGoal} from '../src/services/agent-series-goal.js';
import {DeliveryLedger} from '../src/services/agent-delivery-review.js';
test('accepted storyboard preserves the approved range, cover, ZIP and gallery, never counts a text file as ZIP',()=>{
 const goal=seriesGoal([{role:'assistant',content:'一张图片一个独立场景，禁止四宫格。3:4 排字。已完成的第01—09幅保留。第10—28幅全部重新独立生成。另做一张独立封面。最终交付28幅正文＋1张封面、完整图集及ZIP压缩包。是否按这个标准重新制作？'},{role:'user',content:'重新制作'}]);
 assert.deepEqual(goal,{start:10,end:28,cover:true,zip:true,gallery:29,narrative:true,separate:true,ratio:'3:4',lettering:true});
 assert.equal(seriesGoal([{role:'user',content:'不要生成28张图片'}]),undefined);
 const ledger=new DeliveryLedger();ledger.setSeries(goal!);
 for(let i=0;i<20;i++)ledger.observe({name:'image_edit',arguments:JSON.stringify({prompt:i?`第${i+9}幅`:'封面'})},{ok:true,assetId:i+1,url:'local'});
 ledger.observe({name:'create_gallery',arguments:'{}'},{expectedCount:29,resolvedCount:29,galleryId:'a',ok:true});
 for(const [name,attachmentId] of [['draft.txt',1],['final.zip',2]]){
  const file={name,attachmentId,size:5,url:'local'};
  ledger.observe({name:'run_python',arguments:'{}'},{deliveredFiles:[file],artifact:{files:[file]}});
  assert.equal(new DeliveryLedger(ledger.snapshot()).pending,attachmentId===1);
 }
});
test('an early visual response cannot end an unfinished series, and the next turn inherits receipts',async t=>{
 const {repo,runs,db}=turnFixture(t);
 const edit=(i:number)=>call('image_edit',{image_source:'asset_id',asset_id:42,prompt:`第${i}幅 独立场景`});
 const ids:number[]=[];
 for(const version of [1,2]){
  const service=runs(version===1?[[edit(1),edit(2)],'[visual:pass,fail,pass] stopped',[edit(3)],'done','blocked']:[[edit(4)],'[visual:pass,pass,pass] done']);
  (service as any).images={async edit(){const assetId=100+ids.length;ids.push(assetId);return {ok:true,assetId,url:`https://cdn.example/${assetId}`};},async findOwned(_u:number,id:number){return {assetId:id,url:`https://cdn.example/${id}`,contentType:'image/png'};}};
  const work={...message(),runVersion:version};
  await repo.claimTurn(42,7,version===1?'制作4张独立图片，故事场景':'继续制作',[],{dispatch:work});
  await runAgentRunBatch({queue:'test',messages:[{body:work,ack(){},retry(){assert.fail();}}]},{runs:service,approvals:{} as any},{waitUntil(){}});
  const state=await repo.previousDelivery(42,7,version+1);
  if(version===1){assert.deepEqual(ids,[100,101,102]);assert.equal(state?.savedAssets?.length,3);assert.equal(await repo.previousDelivery(43,7,2),undefined);}
  else {assert.equal(state,undefined);assert.equal(ids.length,4);assert.equal((db.raw.prepare('select status from agent_conversation where id=7').get() as any).status,'ready');}
 }
});

test('legacy confirmed proposal and last two saved receipts restore their actual positions',async t=>{
 const {repo,runs,db}=turnFixture(t);
 db.raw.exec(`UPDATE agent_conversation SET run_version=2 WHERE id=7;
 INSERT INTO agent_message(conversation_id,run_version,role,kind,content) VALUES
 (7,1,'assistant','answer','每幅独立场景。第10—28幅全部重新独立生成。另做一张独立封面。最终交付28幅正文＋1张封面、完整图集及ZIP压缩包。是否按这个标准直接重新制作？'),
 (7,2,'user','message','重新制作'),(7,2,'assistant','answer','未通过视觉检查');`);
 t.mock.method(repo,'previousImageReceipts',async()=>[{tool:'image_edit',assetId:404,prompt:'独立封面'},{tool:'image_edit',assetId:403,prompt:'第二集10，重构'}]);
 const version=await repo.claimTurn(42,7,'继续制作',[]);
 const service=runs(['partial','blocked']);
 await service.executeTurn(42,7,version,()=>{});
 const saved=await repo.previousDelivery(42,7,4);
 assert.deepEqual(saved?.positions,{cover:404,'10':403});
 assert.equal(saved?.goals?.savedImages,20);
 const ledger=new DeliveryLedger(saved);ledger.restoreVerifiedImage(500,'第10幅 修正');
 assert.match(ledger.progress(true),/2\/20/);
 assert.equal(seriesGoal([{role:'user',content:'制作第1—20页PPT'}]),undefined);
});

test('multi-batch Python visual inspection across distinct attachments advances research progress instead of stalling at maxSegments', async t => {
  const { repo, runs, db } = turnFixture(t);
  const service = runs([
    [call('run_python', { code: 'inspect 1', attachmentIds: [101] })],
    [call('run_python', { code: 'inspect 2', attachmentIds: [102] })],
    [call('run_python', { code: 'inspect 3', attachmentIds: [103] })],
    '全量审核完成：第102页人物手部存在瑕疵，其余合格。',
  ]);
  const internal = service as any;
  internal.policy = { ...internal.policy, autoContinue: true, maxSegments: 2 };
  for (const id of [101, 102, 103]) {
    db.raw.prepare(
      "INSERT INTO agent_attachment(id, user_id, object_key, name, content_type, size_bytes) VALUES(?, 42, ?, ?, 'image/jpeg', ?)",
    ).run(id, `storage:42:${id}`, `page_${id}.jpg`, 4 * 1024 * 1024);
  }
  const queued: any[] = [];
  internal.runDispatcher = {
    async dispatch(msg: any) { queued.push(msg); },
  };
  internal.codeSandbox = {
    configured: true,
    async execute() {
      return {
        ok: true,
        exitCode: 0,
        deliveredFiles: [],
        inspectAttachments: [{ id: -1, name: 'crop.jpg', url: 'data:image/jpeg;base64,YQ==', dataUrl: 'data:image/jpeg;base64,YQ==', contentType: 'image/jpeg', size: 10 }],
        inspectedImages: [{ name: 'crop.jpg', contentType: 'image/jpeg', size: 10, width: 100, height: 100 }],
        hint: 'preview_available',
      };
    },
  };
  const first = message();
  await repo.claimTurn(42, 7, '用 python 全量审核所有已生成图片文件', [], { dispatch: first });
  queued.push(first);
  while (queued.length) {
    const next = queued.shift();
    await runAgentRunBatch(
      { queue: 'test', messages: [{ body: next, ack() {}, retry() { assert.fail(); } }] },
      { runs: service, approvals: {} as any },
      { waitUntil() {} },
    );
  }
  const answer = String(db.raw.prepare("SELECT content FROM agent_message WHERE kind='answer' ORDER BY id DESC LIMIT 1").get()!.content);
  assert.doesNotMatch(answer, /多次尝试仍未取得新的交付结果/);
  assert.match(answer, /全量审核完成/);
  const { readToolBatch } = await import('../src/services/agent-tool-batch.js');
  const parsed = readToolBatch(JSON.stringify({
    schema: 1,
    actions: [],
    signatures: [],
    callsExecuted: 2,
    mutationRevision: 0,
    segment: 1,
    projectPages: ['s:1:251', 's:2:491', 't:0:12345'],
    ...message(),
  }));
  assert.deepEqual(parsed.projectPages, ['s:1:251', 's:2:491', 't:0:12345']);
});

test('queue redelivery after plan_tasks only resumes execution instead of aborting at 0/N pending delivery', async t => {
  const { repo, runs, db } = turnFixture(t);
  const service = runs([
    [call('image_generate', { prompt: '第1幅 重新生成' })],
    '已重新生成第1幅并完成。',
  ]);
  const internal = service as any;
  let generated = 0;
  internal.images = {
    async generate() {
      generated++;
      return { ok: true, assetId: 901, url: 'https://cdn.example/901.png' };
    },
  };
  const work = message();
  await repo.claimTurn(42, 7, '重做1张图片发给我', [], { dispatch: work });
  // Simulate prior worker completing only plan_tasks + delivery_checkpoint(0/1) before dying
  await repo.startToolInvocation({
    conversationId: 7,
    runVersion: 1,
    invocationId: 'plan-only-1',
    toolName: 'plan_tasks',
    argumentsJson: '{"items":[{"title":"step1","status":"IN_PROGRESS"}]}',
  });
  await repo.finishToolInvocation({
    conversationId: 7,
    runVersion: 1,
    invocationId: 'plan-only-1',
    toolName: 'plan_tasks',
    argumentsJson: '{"items":[{"title":"step1","status":"IN_PROGRESS"}]}',
    status: 'SUCCEEDED',
    resultJson: '{"ok":true,"total":1,"unfinished":1}',
  });
  await repo.appendEvent(7, 1, 'delivery_checkpoint', {
    pending: true,
    delivery: { goals: { sandboxFiles: 0, savedImages: 1, galleryPages: 0 }, savedAssets: [], completeGalleryPages: 0, target: 0, attachments: [], galleries: [] },
  });
  await runAgentRunBatch(
    { queue: 'test', messages: [{ body: work, ack() {}, retry() { assert.fail(); } }] },
    { runs: service, approvals: {} as any },
    { waitUntil() {} },
  );
  assert.equal(generated, 1);
  const answer = String(db.raw.prepare("SELECT content FROM agent_message WHERE kind='answer' ORDER BY id DESC LIMIT 1").get()!.content);
  assert.doesNotMatch(answer, /交付尚未完成/);
  assert.match(answer, /已重新生成/);
});
