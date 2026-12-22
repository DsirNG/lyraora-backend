import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { call, turnFixture } from './support/turn-fixture.js';
import { AgentToolApprovalService } from '../src/services/agent-tool-approval-service.js';
import { D1AgentToolApprovalMapper } from '../src/mappers/d1-agent-tool-approval-mapper.js';
import { TestD1 } from './support/d1.js';
import { AgentContentToolsService } from '../src/services/agent-content-tools-service.js';
import { ContentAgentToolsMapper } from '../src/mappers/content-agent-tools-mapper.js';
import { D1BlogManagementMapper } from '../../content-automation/src/mappers/d1-blog-management-mapper.js';
import { BlogManagementService } from '../../content-automation/src/services/blog-management-service.js';
import { handleBlogManagementRequest } from '../../content-automation/src/controllers/blog-management-controller.js';

// HTTP contract test: real owner checks, mapper, migration and CAS. No external bindings.
function fixture(t: test.TestContext, original: string) {
  const sql = (name: string) =>
    readFileSync(new URL(`../../content-automation/migrations/${name}.sql`, import.meta.url), 'utf8');
  const migrations = readdirSync(new URL('../../content-automation/migrations/', import.meta.url))
    .filter((name) => name.endsWith('.sql') && name < '0023')
    .sort();
  const db = new TestD1(migrations.map((name) => sql(name.slice(0, -4))).join('\n'));
  t.after(() => db.raw.close());
  db.raw.exec("INSERT INTO blog_category(id,name) VALUES('note','note')");
  const objects = new Map<string, string>();
  const big = Buffer.byteLength(original) > 262144;
  if (big) objects.set('old', original);
  db.raw
    .prepare(
      `INSERT INTO blog_post(id,user_id,title,summary,category_id,content_inline,content_object_key)
    VALUES(88,42,'article','summary','note',?,?)`,
    )
    .run(big ? null : original, big ? 'old' : null);
  db.raw.exec(sql('0023_article_body_revision'));
  const repo = new D1BlogManagementMapper(db as any);
  const content = new BlogManagementService(repo, {
    async read(k: string) {
      return objects.get(k)!;
    },
    async write(k: string, v: string) {
      objects.set(k, v);
    },
    async delete(k: string) {
      objects.delete(k);
    },
  });
  const requests: string[] = [];
  const tools = new AgentContentToolsService(
    new ContentAgentToolsMapper({
      CONTENT_AUTOMATION_SERVICE_URL: 'https://local.invalid',
      CONTENT_AUTOMATION_SERVICE_TOKEN: 'local',
      CONTENT_AUTOMATION_SERVICE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/api/blog/categories" && request.method === "GET")
            return Response.json({code:200, data:[{id:"ai",name:"人工智能"}]});
          requests.push(request.method);
          return handleBlogManagementRequest(request, content);
        },
      },
    } as any),
  );
  const read = async (args = {}) =>
    (await tools.execute(42, 'get_blog_post', { postId: 88, ...args })).data.draft as any;
  const edit = (args: object, key = crypto.randomUUID()) =>
    tools.execute(42, 'update_blog_draft', { postId: 88, ...args }, key);
  const body = async () => (await content.findMine(42, 88))!.content;
  return { db, repo, content, objects, requests, tools, read, edit, body };
}

test('a model returning just the third paragraph cannot overwrite the entire article', async () => {
  let writes = 0;
  const tools = new AgentContentToolsService({
    async updateBlogDraft() {
      writes++;
      return { data: {}, answer: '' };
    },
  } as any);
  await assert.rejects(tools.execute(42, 'update_blog_draft', { postId: 88, content: '仅修改的那一段' }, 'attempt'), {
    status: 400,
  });
  assert.equal(writes, 0);
});

for (const length of [61000, 110000])
  test(`local article edit preserves remaining ${length} characters, rejects stale edits and supports undo`, async (t) => {
    const old = '第一段\r\n\r\n第二段\r\n\r\n第三段原文\r\n\r\n'.padEnd(length - 5, '文') + '结尾保留。';
    const f = fixture(t, old);
    const first = await f.read({ limit: 32 });
    assert.equal(first.content, old.slice(0, 32));
    assert.equal(first.nextOffset, 32);
    assert.equal((await f.read({ offset: first.nextOffset, limit: 32 })).content, old.slice(32, 64));
    assert.ok((await f.read({ locate: '结尾保留' })).content.includes('结尾保留'));
    assert.ok(first.bodyVersion);
    const patch = { bodyVersion: first.bodyVersion, before: '第三段原文', after: '新段落 $& $1' };
    await assert.rejects(f.edit({ ...patch, before: '文' }), { status: 409 });
    await assert.rejects(f.edit({ ...patch, before: '不存在' }), { status: 409 });
    await assert.rejects(f.tools.execute(7, 'update_blog_draft', { postId: 88, ...patch }, 'wrong-owner'), {
      status: 403,
    });
    await f.edit(patch);
    assert.equal(await f.body(), old.split('第三段原文').join(patch.after));
    await assert.rejects(f.edit(patch), { status: 409 });
    const latest = await f.read();
    assert.notEqual(latest.bodyVersion, first.bodyVersion);
    assert.equal(latest.canRestore, true);
    const restore = { postId: 88, bodyVersion: latest.bodyVersion, restorePrevious: true };
    assert.equal(AgentContentToolsService.needsApproval('update_blog_draft', restore), true);
    await assert.rejects(f.edit(restore), { status: 409 });
    await f.tools.executeApprovedMutation(42, 'update_blog_draft', restore, 'approved');
    assert.equal(await f.body(), old);
    const beforeManual = await f.read();
    await f.content.update(42, 88, { content: '手动更新' });
    await assert.rejects(f.edit({ ...patch, bodyVersion: beforeManual.bodyVersion }), { status: 409 });
    assert.equal((await f.read()).canRestore, false);
    assert.equal(f.objects.size, 0);
  });

test('CAS loser cannot replace text, tags or undo, including an in-flight OSS write', async (t) => {
  const f = fixture(t, 'alpha beta');
  const initial = await f.read();
  const original = f.repo.update.bind(f.repo);
  let raced = false;
  t.mock.method(f.repo, 'update', async (...args: Parameters<typeof original>) => {
    if (!raced) {
      raced = true;
      await f.content.update(42, 88, { content: 'concurrent writer', tags: ['winner'] });
    }
    return original(...args);
  });
  await assert.rejects(f.content.update(42, 88, { content: '中'.repeat(100000), tags: ['loser'] }), { status: 409 });
  assert.equal(await f.body(), 'concurrent writer');
  assert.deepEqual((await f.content.findMine(42, 88))!.tags, ['winner']);
  assert.notEqual((await f.read()).bodyVersion, initial.bodyVersion);
  assert.equal(f.objects.size, 0);
});

test('page boundaries never split supplementary characters and one edit consumes a version only once', async (t) => {
  const f = fixture(t, 'A🌙B title');
  const initial = await f.read({ limit: 2 });
  assert.equal(initial.content, 'A');
  assert.equal((await f.read({ offset: initial.nextOffset, limit: 2 })).content, '🌙');
  const patch = { bodyVersion: initial.bodyVersion, before: 'title', after: 'edited' };
  const outcomes = await Promise.allSettled([f.edit(patch), f.edit(patch)]);
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await f.body(), 'A🌙B edited');
});

for (const decision of ['approve', 'deny', 'stale'])
  test(`EDIT-02 restore approval: ${decision}`, async (t) => {
    const f = fixture(t, 'previous draft');
    await f.edit({ bodyVersion: (await f.read()).bodyVersion, before: 'previous', after: 'new' });
    const version = (await f.read()).bodyVersion;
    const { repo, db, runs } = turnFixture(t);
    const approvals = new AgentToolApprovalService(
      new D1AgentToolApprovalMapper(db as any),
      repo,
      {} as any,
      undefined,
      f.tools,
    );
    const service = runs(
      [[call('update_blog_draft', { postId: 88, restorePrevious: true, bodyVersion: version })]],
      f.tools,
      approvals,
    );
    const v = await service.claimTurn(42, 7, '请撤销刚才对 88 号草稿的修改', []);
    assert.equal((await service.executeTurn(42, 7, v, () => {})).awaitingApproval, true);
    assert.equal(await f.body(), 'new draft');
    const [pending] = (await approvals.list(42, 7))!;
    assert.match(JSON.stringify(pending.summary), /恢复/);
    assert.match(JSON.stringify(pending.summary), new RegExp(version));
    if (decision === 'stale') await f.content.update(42, 88, { content: 'manual' });
    await approvals.decide(42, 7, pending.id, decision !== 'deny', null);
    assert.equal(
      await f.body(),
      decision === 'approve' ? 'previous draft' : decision === 'deny' ? 'new draft' : 'manual',
    );
    assert.equal(
      db.raw.prepare('SELECT status FROM agent_tool_invocation').get()?.status,
      decision === 'approve' ? 'SUCCEEDED' : 'FAILED',
    );
  });

for (const valid of [false, true])
  test(`EDIT-03 full turn through content: ${valid ? 'exact replacement' : 'partial overwrite refused'}`, async (t) => {
    const old = '开头'.padEnd(30500, '文') + '第三段原文' + '尾'.repeat(30500);
    const f = fixture(t, old);
    const revision = (await f.read()).bodyVersion;
    f.requests.length = 0;
    const { runs, db } = turnFixture(t);
    const service = runs(
      [
        [call('get_blog_post', { postId: 88, locate: '第三段原文' })],
        [
          call(
            'update_blog_draft',
            valid
              ? { postId: 88, bodyVersion: revision, before: '第三段原文', after: '仅修改的那一段' }
              : { postId: 88, content: '仅修改的那一段' },
          ),
        ],
        valid ? 'ok' : 'refused',
      ],
      f.tools,
    );
    const version = await service.claimTurn(
      42,
      7,
      '修改 88 号草稿，只改第三段，其他段落原样保留，保存到原草稿。',
      [],
    );
    await service.executeTurn(42, 7, version, () => {});
    assert.deepEqual(f.requests, valid ? ['GET', 'PUT'] : ['GET']);
    assert.equal(await f.body(), valid ? old.replace('第三段原文', '仅修改的那一段') : old);
    const journal = db.raw
      .prepare("SELECT status FROM agent_tool_invocation WHERE tool_name='update_blog_draft'")
      .get();
    assert.equal(journal?.status, valid ? 'SUCCEEDED' : 'FAILED');
  });

test('a lost D1 response must not delete a possibly committed OSS object', async (t) => {
  const f = fixture(t, '正文'.repeat(50000) + '旧版本');
  const first = await f.read();
  const commit = f.repo.update.bind(f.repo);
  t.mock.method(f.repo, 'update', async (...args: Parameters<typeof commit>) => {
    await commit(...args);
    throw new Error('lost response');
  });
  await assert.rejects(f.edit({ bodyVersion: first.bodyVersion, before: '旧版本', after: '新版本' }), {
    status: 503,
  });
  assert.equal((await f.body())?.endsWith('新版本'), true);
  assert.equal(f.objects.size, 2);
});

test('a legacy response without a version cannot be used to edit an article', async (t) => {
  const f = fixture(t, '原文');
  const mapper = (f.tools as any).content;
  t.mock.method(mapper, 'call', async () => ({ code: 200, data: { id: 88, title: 'article', content: '原文' } }));
  await assert.rejects(f.read(), { status: 409 });
  await assert.rejects(f.edit({ bodyVersion: 'a'.repeat(32), before: '原文', after: '修改' }), { status: 503 });
  assert.equal(await f.body(), '原文');
});
