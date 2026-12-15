import { GalleryStore } from '../.test-build/services/agent-gallery.js';
import { D1AdminConversationMapper } from '../.test-build/mappers/d1-admin-conversation-mapper.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { adminReportQuery } from '@dinqor/worker-runtime';
import { testD1 } from '../../../scripts/test-d1.mjs';
import { D1AdminReportMapper } from '../.test-build/mappers/d1-admin-report-mapper.js';
import { D1AgentConversationMapper } from '../.test-build/mappers/d1-agent-conversation-mapper.js';
import { D1AgentRunMapper } from '../.test-build/mappers/d1-agent-run-mapper.js';

for (const analyze of [false, true]) {
  test(`reports, workspace and model history skip unrelated streaming events (analyze=${analyze})`, async t => {
    const db = testD1(new URL('../migrations/', import.meta.url));
    t.after(() => db.close());
    db.sqlite.exec(`
      INSERT INTO agent_conversation(id,user_id,title) VALUES (1,2,'a');
      INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES
        (1,1,'tool_start','{"tool":"search_web","invocationId":"s"}'),
        (1,1,'tool_start','{"tool":"run_python","invocationId":"p","args":{"purpose":"demo"}}'),
        (1,1,'tool_result','{"tool":"run_python","invocationId":"p","result":{"ok":true}}'),
        (1,1,'tool_start','invalid'), (1,1,'tool_stage','invalid');
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
      INSERT INTO agent_event(conversation_id,run_version,event_type,data_content)
        SELECT 1,1,'delta','{}' FROM seq;
      ${analyze ? 'ANALYZE;' : ''}
    `);
    // Explain the SQL actually issued by the mappers, with the same bound parameters.
    const plans = [];
    const binding = { ...db.binding, prepare(sql) {
      return { bind(...args) {
        if (sql.includes('agent_event')) {
          plans.push(db.sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join('\n'));
        }
        return db.binding.prepare(sql).bind(...args);
      } };
    } };
    const report = new D1AdminReportMapper(binding);
    const workspace = new D1AgentConversationMapper(binding);
    const q = { ...adminReportQuery(new URL('https://test?days=30')), scope: 'search' };
    assert.equal((await report.report(q)).total, 1);
    assert.equal((await report.generationTasks(q)).total, 0);
    const rows = await workspace.listWorkspaceResults(1, 2);
    assert.equal(JSON.parse(rows[0].dataContent).trace.purpose, 'demo');
    assert.equal((await workspace.listWorkspaceResults(1)).length, 1);
    await new D1AgentRunMapper(binding).recentToolResults(1);
    db.sqlite.exec(`INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES
      (1,1,'tool_result','{"tool":"image_generate","result":{"assetId":42}}'),
      (1,1,'tool_end','{"tool":"image_generate","result":{"assetId":43}}'),
      (1,1,'tool_error','invalid')`);
    const gallery = new GalleryStore(binding);
    assert.deepEqual((await gallery.list(2, 1, '', 20000)).items.map(i => i.assetId), [42]);
    assert.deepEqual((await gallery.list(3, 1, '', 20000)).items, []);
    const diagnostics = await new D1AdminConversationMapper(binding).inspect(1, {
      section: 'invocations', afterId: 0, untilId: null, limit: 1,
    });
    assert.equal(diagnostics.counts.invocations, 2);
    assert.equal(diagnostics.nextAfterId, 1);
    assert.equal(JSON.parse(diagnostics.records[0].arguments_json).purpose, 'demo');
    const [galleryPlan, otherPlan, countPlan, eventCount, pagePlan] = plans.splice(6);
    for (const plan of [galleryPlan, otherPlan, countPlan, pagePlan]) {
      assert.match(plan, /idx_event_workspace_results/, plan);
    }
    assert.doesNotMatch(countPlan, /CO-ROUTINE|TEMP B-TREE|SEARCH a USING/);
    assert.match(eventCount, /idx_agent_event_conversation_run_id/);
    assert.match(plans[0], /idx_event_report_outcomes/);
    assert.equal(plans[1].match(/idx_event_report_outcomes/g)?.length, 2, plans[1]);
    const expected = ['report_starts', 'report_starts', 'workspace_results', 'stage_lookup', 'workspace_results', 'workspace_results'];
    assert.equal(plans.length, expected.length);
    for (const [i, name] of expected.entries()) assert.match(plans[i], new RegExp('idx_event_' + name));
  });
}
