import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planningPrompt, critiquePrompt, parseCritique, referencesFor, presentationImageBudget,
} from '../.test-build/services/agent-presentation-art.js';
import { directorBrief } from '../.test-build/services/agent-presentation-director.js';
import { createPresentationTools } from '../.test-build/services/agent-presentation-tool-adapters.js';

test('art direction supplies trusted, audience-specific guidance without copying the request or granting image spend', () => {
  const marker = 'UNTRUSTED_OVERRIDE';
  const plan = planningPrompt('季度经营分析 ' + marker);
  assert.ok(plan.endsWith(JSON.stringify(referencesFor('季度经营分析'))));
  assert.ok(!plan.includes(marker));
  for (const field of ['audience', 'concept', 'style', 'frames', 'purpose', 'composition', 'visual', 'evidence']) {
    assert.ok(plan.includes(field), field);
  }
  assert.match(plan, /品牌/);
  assert.match(plan, /无图/);
  assert.doesNotMatch(plan, /必须明暗交替|每\s*\d+\s*[至-]\s*\d+\s*页/);
  assert.equal(presentationImageBudget(plan), 0);
  assert.match(directorBrief('季度经营分析 ' + marker), /比较基准/);
  assert.match(directorBrief('科技发布 ' + marker), /产品/);
  assert.match(directorBrief('图书馆 ' + marker), /图注/);
  assert.ok(!directorBrief('科技发布 ' + marker).includes(marker));
});

test('review uses batch-local visual evidence and gives parser-compatible repair instructions', () => {
  assert.match(critiquePrompt, /本批.*未见页/);
  assert.match(critiquePrompt, /重叠文字/);
  assert.match(critiquePrompt, /主体裁切/);
  assert.doesNotMatch(critiquePrompt, /2倍以上|缺乏深色过渡/);
  const examples = critiquePrompt.match(/\{"issues":\[.*?\]\}/g);
  assert.ok(examples?.length === 2);
  assert.equal(parseCritique(examples[0], 1)?.[0]?.page, 1);
  assert.deepEqual(parseCritique(examples[1], 1), []);
});

test('get_presentation keeps structural findings separate from an actual review and preserves page numbering', async () => {
  const tools = createPresentationTools({
    async action() {
      return {
        status: 'completed', version: 1, files: { previews: [] },
        deck: { title: 'Example', slides: [{ layout: 'cover' }, { layout: 'canvas', elements: [] }] },
        visualReview: { changed: [], remaining: [2] },
      };
    },
  }, async () => {});
  const read = tools.get('get_presentation');
  assert.match(read.definition().description, /仅有 JSON.*不能声称已看图/);
  const { data } = await read.execute({
    userId: 1, invocationId: 'read', idempotencyKey: 'read', signal: new AbortController().signal,
  }, { id: 'a'.repeat(32) });
  assert.deepEqual(data.files.previews, []);
  assert.match(data.designReview[0], /^第2页.*有预览时/);
  assert.match(tools.get('revise_presentation_slide').definition().description, /页码从1开始.*slideIndex从0开始/);
});
