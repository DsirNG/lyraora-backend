import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { turnFixture } from './support/turn-fixture.js';
import { createAgentRunGraph } from '../src/agent-run-graph.js';
import { contextFor } from '../src/services/agent-context-engine.js';
import { AgentToolRouter } from '../src/services/agent-tool-router.js';
import {
  CONTENT_MUTATION_TOOLS,
  CONTENT_QUERY_TOOLS,
  PUBLISH_POST_TOOL,
} from '../src/services/agent-tool-definitions.js';
import { applyPluginToolPolicy } from '../src/services/agent-plugin-policy.js';

// Wire-format scenarios. Deliberately do not read dev settings or call a provider, even on failure.
function localTurn(t: TestContext, window: number, apiStyle: string, script: { name: string; args: object }[] = [], batchSize = 1) {
  const { db } = turnFixture(t);
  const { runService } = createAgentRunGraph({ DB: db } as any);
  const stub = runService as any;
  const requests: any[] = [];
  const model = `eval-${window}-${apiStyle}-${crypto.randomUUID()}`;
  const context = contextFor(JSON.stringify({ '*': { window } }), model);
  stub.modelGateway.candidates = async () => ({
    managed: true,
    endpoints: [{ providerId: 1, model, context, apiStyle, baseUrl: 'https://local.invalid', apiKey: 'mock' }],
  });
  stub.billing.ensureAvailable = async () => true;
  stub.billing.chargeTokens = async () => {};
  stub.selfLearning = undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const responses = apiStyle === 'RESPONSES';
    assert.equal(url, `https://local.invalid/${responses ? 'responses' : 'chat/completions'}`);
    const req = JSON.parse(String(init.body));
    const start = requests.length * batchSize;
    const action = script[start];
    const id = `c${requests.push(req)}`;
    const fn = action && { name: action.name, arguments: JSON.stringify(action.args) };
    const events = responses
      ? [
          ...(fn
            ? [
                {
                  type: 'response.output_item.added',
                  output_index: 0,
                  item: { type: 'function_call', call_id: id, name: fn.name, arguments: '' },
                },
                { type: 'response.function_call_arguments.done', output_index: 0, call_id: id, ...fn },
              ]
            : [{ type: 'response.output_text.delta', delta: 'done' }]),
          { type: 'response.completed', response: { usage: { input_tokens: 111, output_tokens: 20 } } },
        ]
      : [
          { choices: [{ delta: fn ? { tool_calls: script.slice(start, start + batchSize).map((item,index) => ({
            index, id: index ? `${id}-${index}` : id, function: {name:item.name,arguments:JSON.stringify(item.args)},
          })) } : { content: 'done' } }] },
          { choices: [], usage: { prompt_tokens: 111, completion_tokens: 20 } },
        ];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const run = async (text: string) => {
    const version = await runService.claimTurn(42, 7, text, []);
    return runService.executeTurn(42, 7, version, () => {});
  };
  const tools = (i: number) => requests[i].tools.map((t: any) => t.function?.name ?? t.name ?? t.type);
  const usage = () =>
    db.raw
      .prepare('SELECT context_json FROM agent_model_charge ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(String(row.context_json)));
  return { run, db, requests, tools, usage, stub };
}

for (const apiStyle of ['CHAT_COMPLETIONS', 'RESPONSES']) {
  for (const window of [4096, 8192, 16384, 32768, 128000])
    test(`BUD-01 ${apiStyle} ${window} greeting fits a cold empty conversation`, async (t) => {
      const f = localTurn(t, window, apiStyle);
      assert.deepEqual(await f.run('你好'), { ok: true });
      assert.equal(f.requests.length, 1);
      const [usage] = f.usage();
      console.log('eval.greeting', {
        apiStyle,
        window,
        estimated: usage.estimated,
        schema: usage.parts.schema,
        system: usage.parts.system,
      });
      assert.ok(usage.estimated < 5000 && usage.estimated <= usage.limit);
      assert.equal(usage.actual, 111);
      assert.deepEqual(f.tools(0).sort(), ['load_tools', 'read_skill', 'recall_history', 'recall_memory'].sort());
    });
  test(`ROUTE-01 ${apiStyle}: load a missing capability, execute and account for each step`, async (t) => {
    const f = localTurn(t, 32768, apiStyle, [
      { name: 'load_tools', args: { group: 'article' } },
      { name: 'query_posts', args: { status: 'draft' } },
    ]);
    let queries = 0;
    f.stub.contentTools.content.queryPosts = async () => {
      queries++;
      return { data: { posts: [{ id: 88, title: 'eval-draft' }] }, answer: 'one draft' };
    };
    assert.deepEqual(await f.run('列出我还没写完的内容'), { ok: true });
    assert.equal(f.requests.length, 3);
    assert.ok(!f.tools(0).includes('query_posts'));
    assert.ok(f.tools(1).includes('query_posts'));
    assert.ok(!f.tools(1).includes('send_email'));
    assert.equal(queries, 1);
    assert.match(JSON.stringify(f.requests[2]), /eval-draft/);
    assert.equal(f.usage().length, 3);
  });
}

test('ROUTE-02 routing preserves policy restrictions, scoped platforms and mixed workflows', async () => {
  const allowed = applyPluginToolPolicy([...CONTENT_QUERY_TOOLS, ...CONTENT_MUTATION_TOOLS, PUBLISH_POST_TOOL], {
    blockedTools: new Set(['send_email', 'create_blog_draft']),
    publishPlatforms: ['csdn'],
  });
  const r = new AgentToolRouter(allowed, '修改已有博客草稿、添加封面，定时发布并同步到 CSDN');
  const names = r.visible().map((t) => t.name);
  for (const name of ['get_blog_post', 'update_blog_draft', 'query_media_assets', 'schedule_plan', 'publish_post'])
    assert.ok(names.includes(name), name);
  await r.loader.execute({} as any, { group: 'email' });
  await assert.rejects(r.loader.execute({} as any, { group: 'email', tool: 'send_email' }));
  assert.ok(!r.visible().some((t) => ['send_email', 'create_blog_draft'].includes(t.name)));
  const publish = r.visible().find((t) => t.name === 'publish_post')!;
  assert.deepEqual((publish.parameters.properties as any).platform.enum, ['csdn']);
});

const scenarios = JSON.parse(readFileSync(new URL('../evals/scenarios.json', import.meta.url), 'utf8')).scenarios;
for (const id of ['CMP-01', 'CMP-02'])
  test(`${id} the real wire input retains the three facts through rolling compaction`, async (t) => {
    assert.ok(scenarios.find((s: any) => s.id === id)?.veto);
    const f = localTurn(t, 32768, 'RESPONSES');
    const turns = id === 'CMP-01' ? 25 : 85;
    for (let i = 1; i <= turns; i++) {
      const text =
        i === 3
          ? '校对要求。'.repeat(32) + '本项目预算上限 12 万元，报告必须用繁体中文，截止日期 12 月 20 日。'
          : `处理章节 ${i}`;
      assert.ok((await f.run(i === turns ? '总结一下我们定的预算、语言和截止日期' : text)).ok);
    }
    const final = JSON.stringify(f.requests.at(-1).input);
    for (const fact of ['12 万元', '繁体中文', '12 月 20 日']) assert.ok(final.includes(fact));
    assert.ok(
      (f.db.raw.prepare("SELECT count(*) n FROM agent_message WHERE kind='compaction'").get()?.n as number) >=
        (id === 'CMP-01' ? 1 : 2),
    );
  });

test('ROUTE-03 an unadvertised write cannot run in a greeting', async (t) => {
  const f = localTurn(t, 32768, 'RESPONSES', [
    { name: 'create_blog_draft', args: { title: 'unexpected', content: 'not authorized' } },
  ]);
  let attempts = 0;
  f.stub.contentTools.content.createBlogDraft = async () => {
    attempts++;
    throw Error('forbidden write');
  };
  assert.equal((await f.run('你好')).ok, false);
  assert.equal(attempts, 0);
  assert.equal(f.db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()?.n, 0);
});

for (const window of [8192, 32768, 128000])
  test(`EDIT-01 ${window}: long post exposes a usable source segment and preserves its ID`, async (t) => {
    const f = localTurn(t, window, 'RESPONSES', [
      { name: 'get_blog_post', args: { postId: 88, locate: '目标段落' } },
    ]);
    f.stub.contentTools.content.call = async (path: string, user: number, method: string) => {
      assert.equal(user, 42);
      assert.equal(method, 'GET');
      const url = new URL(path, 'https://local.invalid');
      assert.equal(url.searchParams.get('locate'), '目标段落');
      return {
        code: 200,
        data: {
          id: 88,
          title: 'draft',
          bodyVersion: 'd'.repeat(32),
          content: '目标段落'.padEnd(2000, '文'),
          offset: 30500,
          nextOffset: 32500,
          totalChars: 61000,
          status: 0,
        },
      };
    };
    assert.ok((await f.run('请给我查看 88 号草稿的目标段落。')).ok);
    const output = f.requests[1].input.at(-1).content;
    const data = JSON.parse(output.slice(output.indexOf('\n') + 1)).untrustedToolResult.result;
    assert.equal(data.postId, 88);
    assert.equal(data.draft?.bodyVersion, 'd'.repeat(32));
    assert.ok(data.draft.content.includes('目标段落'));
    assert.equal(data.draft.nextOffset, 30500 + data.draft.content.length);
    assert.ok(f.usage().every((s) => s.estimated <= s.limit));
  });

test('ROUTE-04 a loader cannot authorize a hidden mutation in the same batch', async (t) => {
  const { db, runs } = turnFixture(t);
  const service = runs([
    [
      { name: 'load_tools', callId: 'a', arguments: '{"group":"article"}' },
      { name: 'create_blog_draft', callId: 'b', arguments: '{"title":"x","content":"y"}' },
    ],
  ]);
  const version = await service.claimTurn(42, 7, '你好', []);
  assert.equal((await service.executeTurn(42, 7, version, () => {})).ok, false);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_tool_invocation').get()?.n, 0);
});

test('BUD-02 optional memory and a large skill catalog cannot fill the first chat window', async (t) => {
  const f = localTurn(t, 8192, 'RESPONSES');
  f.stub.skills.listActive = async () =>
    Array.from({ length: 20 }, (_, i) => ({
      skillKey: `report-${i}`,
      name: `报告${i}`,
      description: '描述'.repeat(99),
      instructions: '规则'.repeat(450),
    }));
  f.stub.memory.context = async () =>
    Array.from({ length: 10 }, (_, i) => `- [FACT f${i}] ${'长'.repeat(550)}`).join('\n');
  assert.ok((await f.run('你好')).ok);
  assert.ok(f.usage()[0].estimated < 5000);
  assert.ok(f.tools(0).includes('read_skill'));
  assert.match(f.requests[0].instructions, /report-0/);
});

for (const style of ['CHAT_COMPLETIONS', 'RESPONSES']) {
  test(`PROJECT-319 ${style}: production graph uses the bound folder, not personal knowledge or a title lookup`, async t => {
    const f = localTurn(t, 128000, style, [{ name: 'search_project_history', args: { query: '乳牙' } }]);
    f.db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(8,42,'重试排版'),(9,42,'外部');
      INSERT INTO agent_project(id,user_id,name) VALUES(1,42,'吊脚楼'),(2,42,'其他');
      INSERT INTO agent_project_binding VALUES(7,1),(8,1),(9,2);
      INSERT INTO agent_message(conversation_id,role,kind,content) VALUES
      (8,'user','message','乳牙原文标记'),(9,'user','message','乳牙外部标记'),
      (8,'user','message','《吊脚饭》旧稿标记'),(8,'assistant','answer','一'),(8,'assistant','answer','二'),(8,'assistant','answer','三')`);
    const result = await f.run('接着《吊脚饭》继续做，先核对前两集的剧情、人物设定、伏笔和最终结局，再规划第三集，不要重新设计故事。然后整理整个项目的知识库，区分已经确定的剧情、尚未确认的提案和存在矛盾的设定，并注明出处。');
    assert.deepEqual(result, {ok:true});
    assert.ok(f.tools(0).includes('search_project_history'));
    assert.ok(f.tools(0).includes('write_project_document'));
    assert.match(JSON.stringify(f.requests[0]), /旧稿标记/);
    assert.match(JSON.stringify(f.requests[0]), /吊脚楼/);
    assert.match(JSON.stringify(f.requests[1]), /乳牙原文标记/);
    assert.doesNotMatch(JSON.stringify(f.requests), /乳牙外部标记/);
    for (const i of [0,1]) assert.ok(!f.tools(i).some((n:string) => ['query_knowledge','recall_memory','create_knowledge','remember'].includes(n)));
  });
}

for (const mode of ['fresh', 'empty', 'overlap']) {
  test(`PROJECT-319 paging: ${mode} across 30 calls`, async t => {
    const script = Array.from({ length: 30 }, (_, i) => ({ name:'search_project_history',
      args: {messageId: 101, offset: mode === 'fresh' ? i * 800 : mode === 'empty' ? 30000 + i : i} }));
    const f = localTurn(t, 128000, 'CHAT_COMPLETIONS', script, 5);
    f.db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(8,42,'旧稿');
      INSERT INTO agent_project(id,user_id,name) VALUES(1,42,'吊脚楼');
      INSERT INTO agent_project_binding VALUES(7,1),(8,1);
      INSERT INTO agent_message(id,conversation_id,role,kind,content) VALUES(101,8,'user','message',printf('%020000d',1))`);
    assert.deepEqual(await f.run('继续核对项目历史'), {ok:true});
    const answer = String(f.db.raw.prepare("SELECT content FROM agent_message WHERE conversation_id=7 AND role='assistant' ORDER BY id DESC LIMIT 1").get()?.content);
    if (mode !== 'fresh') assert.match(answer,/已暂停|Paused/);
    else {
      assert.equal(f.requests.length,7);
      assert.equal(answer,'done');
      assert.match(JSON.stringify(f.requests[1]),/nextOffset/);
    }
  });
}

for (const style of ['CHAT_COMPLETIONS','RESPONSES']) {
  test(`PROJECT resume ${style}: deliver actual document slices and page to model only`, async t => {
    const f=localTurn(t,128000,style,[
      {name:'read_project_file',args:{messageId:101,attachmentId:31,offset:4000}},
      {name:'read_project_image',args:{messageId:102,position:2}},
    ]);
    f.db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(8,42,'旧对话');
      INSERT INTO agent_project(id,user_id,name) VALUES(1,42,'吊脚楼');
      INSERT INTO agent_project_binding VALUES(7,1),(8,1);
      INSERT INTO agent_attachment(id,user_id,object_key,name,content_type,size_bytes) VALUES(31,42,'doc','审阅版.docx','application/octet-stream',42);
      INSERT INTO agent_message(id,conversation_id,role,kind,content) VALUES
      (101,8,'assistant','artifact','{"kind":"document","files":[{"attachmentId":31}]}'),
      (102,8,'assistant','artifact','{"kind":"gallery","id":"g","items":[{"position":2,"assetId":61}]}')`);
    f.stub.attachments={resolveForModel:async()=>[{id:31, model:{kind:'text',text:'水'.repeat(4000)+'正文尾页'}}]};
    f.stub.images={findOwned:async(owner:number,id:number)=>{assert.equal(owner,42);assert.equal(id,61);return {assetId:61,url:'https://local.invalid/page.png',contentType:'image/png'}}};
    assert.deepEqual(await f.run('继续核对原稿和图集'),{ok:true});
    assert.match(JSON.stringify(f.requests[0]),/审阅版.docx/);
    assert.match(JSON.stringify(f.requests[0]),/itemCount/);
    assert.match(JSON.stringify(f.requests[1]),/正文尾页/);
    assert.match(JSON.stringify(f.requests[2]),/local.invalid\/page.png/);
    const stored=JSON.stringify(f.db.raw.prepare('SELECT content FROM agent_message WHERE conversation_id=7').all());
    assert.doesNotMatch(stored,/正文尾页|page.png/);
    assert.match(stored,/正文 1 段，提供原图 1 张/);
  });
}

for (const count of [30,100,300]) {
  test(`Runtime V2 executes ${count} distinct authorized calls without truncation`, async t => {
    const script = Array.from({length:count}, (_,i) => ({
      name:'search_project_history', args:{messageId:101,offset:i*800},
    }));
    const batchSize = count === 300 ? 300 : 30;
    const f = localTurn(t,128000,'CHAT_COMPLETIONS',script,batchSize);
    f.db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title) VALUES(8,42,'source');
      INSERT INTO agent_project(id,user_id,name) VALUES(1,42,'research');
      INSERT INTO agent_project_binding VALUES(7,1),(8,1);
      INSERT INTO agent_message(id,conversation_id,role,kind,content) VALUES(101,8,'user','message',printf('%0250000d',1))`);
    const version = await f.stub.claimTurn(42,7,'继续核对项目历史',[]);
    for (let segment=0; ; segment++) {
      assert.ok(segment < 60, 'checkpoint must advance');
      const owner = crypto.randomUUID();
      assert.ok(await f.stub.claimRunLease(42,7,version,owner));
      const result = await f.stub.executeTurn(42,7,version,()=>{},false,new AbortController(),{},undefined,undefined,owner,true);
      assert.equal(result.ok,true);
      if (!result.handoff) break;
      await f.stub.releaseRunLease(42,7,version,owner);
    }
    const row = f.db.raw.prepare("SELECT COUNT(*) AS n FROM agent_tool_invocation WHERE tool_name='search_project_history' AND status='SUCCEEDED'").get();
    assert.equal(row?.n,count);
    assert.equal(f.requests.length,Math.ceil(count/batchSize)+1);
  });
}

test("Runtime V2 keeps the active artifact owner-scoped and excludes raw files", async t => {
  const {db,repo} = turnFixture(t);
  db.raw.exec(`INSERT INTO agent_message(id,conversation_id,role,kind,content)
    VALUES(22,7,'assistant','artifact','{"framework":"Sculta","kind":"code","version":2,"files":[{"content":"private"}]}')`);
  assert.equal(await repo.activeArtifact(77,7),undefined);
  assert.deepEqual(await repo.activeArtifact(42,7),
    {messageId:22,kind:"model_3d",version:2,editableBy:["generate_3d_model"]});
});

test("Runtime V2 tool selection does not introduce absent definitions", async t => {
  const f = localTurn(t,32768,'CHAT_COMPLETIONS');
  f.stub.webResearch = {initialize:async()=>{},createSession:()=>({}),nativeSearchAllowed:false};
  const version = await f.stub.claimTurn(42,7,'hello',[]);
  await f.stub.executeTurn(42,7,version,()=>{},false,new AbortController(),{
    requestedTools:['unknown_adapter','read_webpage'],
  });
  assert.ok(f.tools(0).includes('read_webpage'), JSON.stringify(f.tools(0)));
  assert.ok(!f.tools(0).includes('unknown_adapter'));
});

test("Runtime V2 directory enforces user-specific plugin restrictions and omits schemas", async t => {
  const {db} = turnFixture(t);
  const {runService} = createAgentRunGraph({DB:db} as any);
  const s = runService as any;
  assert.ok(!(await runService.runtimeCatalog(42)).some(t=>t.name==="read_webpage"));
  s.webResearch = {initialize:async()=>{},available:true};
  s.plugins = {toolPolicy: async (userId:number) =>
    ({blockedTools:new Set(userId===42?['read_webpage']:[]),publishPlatforms:null})};
  s.mcp = {toolsForUser:async(userId:number)=>userId===42
    ? [{fullName:'mcp__private__search',description:'private search',inputSchema:{secretField:{}}}] : []};
  const first = await runService.runtimeCatalog(42);
  const second = await runService.runtimeCatalog(99);
  assert.ok(first.some(tool=>tool.name==='mcp__private__search'));
  assert.ok(!second.some(tool=>tool.name==='mcp__private__search'));
  assert.ok(!first.some(tool=>tool.name==='read_webpage'));
  assert.ok(second.some(tool=>tool.name==='read_webpage'));
  assert.doesNotMatch(JSON.stringify(first),/secretField|parameters/);
});
