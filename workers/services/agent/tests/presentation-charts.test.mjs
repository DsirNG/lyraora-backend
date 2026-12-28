import assert from 'node:assert/strict';
import test from 'node:test';
import { composeChart } from '../.test-build/services/agent-presentation-charts.js';
import { presentationCollisions } from '../.test-build/services/agent-presentation-design.js';
import { themeById } from '../.test-build/services/agent-presentation-themes.js';
import { parsePresentationDeck, parsePresentationSlide } from '../.test-build/services/agent-presentation-validation.js';

const kinds = ['line', 'columns', 'dot'];
const counts = [32, 56, 79, 94, 42];
const times = ['17:30', '18:00', '18:30', '19:00', '19:30'];

function bars(values = counts, labels = times, theme = 'paper') {
  const spec = themeById(theme);
  const slide = parsePresentationSlide({
    layout: 'bars', title: '晚间到馆趋势', kicker: '读者需求', subtitle: '工作日',
    chart: { unit: '人', caption: '示例数据', points: values.map((value, index) => ({ value, label: labels[index] })) },
    notes: '记录到馆人次', takeaway: '高峰期增加值守', sources: [{ title: '样例', url: 'https://example.org/' }],
  }, spec.palette, spec);
  return [slide, spec.palette];
}
const markers = slide => slide.elements.filter(e => e.shape === 'ellipse');
const text = slide => slide.elements.filter(e => e.type === 'text').map(e => e.text);
const centerX = e => e.x + e.width / 2;
const centerY = e => e.y + e.height / 2;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, `${a} differs from ${b}`);

test('charts preserve editable labels, units, sources, title, takeaway and caption without stale bar marks', () => {
  const [original, palette] = bars();
  const snapshot = structuredClone(original);
  for (const kind of kinds) {
    const slide = composeChart(kind, original, palette);
    assert.notEqual(slide, original);
    assert.deepEqual(slide.chart, original.chart);
    assert.deepEqual(slide.sources, original.sources);
    assert.equal(slide.notes, original.notes);
    for (const label of text(original)) assert.ok(text(slide).includes(label), label);
    assert.equal(slide.elements.some(e => e.x === 320 && e.radius === 3), false);
    const peak = slide.elements.find(e => e.text === '94人');
    assert.equal(peak.color, palette.accent);
    assert.ok(peak.bold);
  }
  assert.deepEqual(original, snapshot);
});

test('line and dot center coordinates, and column heights, encode the unrounded input values', () => {
  const [source, palette] = bars();
  const line = composeChart('line', source, palette);
  const dot = composeChart('dot', source, palette);
  const columns = composeChart('columns', source, palette);
  const ticks = s => ['0', '100'].map(label => s.elements.find(e => e.text === label));
  const [low, high] = ticks(line).map(centerY);
  const [start, end] = ticks(dot).map(centerX);
  const [base, top] = ticks(columns).map(centerY);
  const barsOnly = columns.elements.filter(e => e.shape === 'rect' && e.height > 40 && e.width > 20);
  assert.equal(barsOnly.length, counts.length);
  assert.match(line.elements.find(e => e.type === 'svg').svg, /<polyline/);
  counts.forEach((value, i) => {
    near(centerY(markers(line)[i]), low - (low - high) * value / 100);
    near(centerX(markers(dot)[i]), start + (end - start) * value / 100);
    near(barsOnly[i].height, (base - top) * value / 100);
    near(barsOnly[i].y + barsOnly[i].height, base);
    near(centerX(markers(line)[i]), centerX(line.elements.find(e => e.text === times[i])));
  });
  assert.equal(markers(line)[3].fill, palette.accent);
  assert.equal(markers(dot)[3].fill, palette.accent);
  assert.equal(barsOnly[3].fill, palette.accent);
});

test('2–8 observations, flat, zero and decimal series are valid through a second canvas parse in both themes', () => {
  for (const theme of ['paper', 'graphite']) {
    for (let n = 2; n <= 8; n++) {
      const labels = Array.from({ length: n }, (_, i) => `${i + 1}月`);
      for (const nums of [labels.map(() => 0), labels.map(() => .125), labels.map((_, i) => i % 2 ? 99 : 0)]) {
        const [source, palette] = bars(nums, labels, theme);
        for (const kind of kinds) {
          const slide = composeChart(kind, source, palette);
          assert.notEqual(slide, source);
          const deck = parsePresentationDeck({ title: '复核', theme, slides: [slide] });
          assert.deepEqual(presentationCollisions(deck), [], `${kind} ${nums}`);
          if (kind === 'columns' && nums.every(v => !v)) {
            assert.equal(slide.elements.some(e => e.type === 'shape' && e.height > 34 && e.width > 20), false);
          }
          if (kind !== 'columns' && nums.every(v => v === nums[0])) {
            assert.equal(new Set(markers(slide).map(kind === 'line' ? centerY : centerX)).size, 1);
            assert.equal(markers(slide).some(e => e.fill === palette.accent), false);
          }
        }
      }
    }
  }
});

test('long labels, occupied plot space and modified bars retain the original editable comparison', () => {
  const [source, palette] = bars();
  const [long] = bars(counts.map(n => n * 1e9), counts.map(() => '需要完整保留的类别名称'.repeat(2)));
  const edited = structuredClone(source);
  edited.elements.find(e => e.text === '94人').text = '纠正后的数值';
  const occupied = structuredClone(source);
  occupied.elements.unshift({ type: 'text', text: '备注', x: 10, y: 240, width: 160, height: 100 });
  for (const kind of kinds) {
    for (const original of [long, edited, occupied]) assert.equal(composeChart(kind, original, palette), original);
  }
});
