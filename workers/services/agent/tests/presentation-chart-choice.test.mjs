import assert from 'node:assert/strict';
import test from 'node:test';
import { directPresentation } from '../.test-build/services/agent-presentation-director.js';

const series = (labels, values = [32, 56, 79, 94, 42]) => labels.map((label, i) => ({ label, value: values[i] }));
const visits = series(['17:30', '18:00', '18:30', '19:00', '19:30']);
function compose(title, points, display, unit = '人', caption = '', layout = 'directed') {
  return directPresentation({
    title: '经营分析', slides: [{ title, layout, chart: { points, unit, caption, display }, notes: '观察', sources: [] }],
  }).slides[0];
}
const line = slide => slide.elements.some(e => e.svg?.includes('<polyline'));
const bars = slide => slide.elements.filter(e => e.x === 320 && e.radius === 3);
const dots = slide => slide.elements.filter(e => e.shape === 'ellipse');
const partition = slide => slide.elements.filter(e => e.type === 'shape' && e.height === 152);

test('a data-backed free composition remains authored even inside a directed deck',()=>{
  const chart = {points:visits,unit:'人',caption:'按工作日每半小时统计，示例数据'};
  const elements = [
    {type:'text',x:66,y:156,width:560,height:100,text:'半小时内少了',fontSize:46},
    {type:'text',x:66,y:298,width:480,height:210,text:'52 人',fontSize:130,bold:true},
    {type:'text',x:695,y:318,width:515,height:68,text:'19:00  94 人    19:30  42 人',fontSize:30},
  ];
  const page = {layout:'canvas',title:'入馆人数回落',chart,elements};
  const result=directPresentation({title:'图书馆',slides:[page,{layout:'directed',title:'到馆量变化',chart}]});
  assert.deepEqual(result.slides[0].elements,elements);
  assert.deepEqual(result.slides[0].chart,chart);
  assert.ok(line(result.slides[1]));
});

test('the author can emphasize a decline, a low point, or nothing without changing observations',()=>{
  const show=(display,emphasis)=>directPresentation({title:'到馆情况',theme:'paper',slides:[{
    title:'晚间回落',layout:'directed',chart:{display,emphasis,unit:'人',caption:'演示',points:visits},
  }]}).slides[0];
  for (const display of ['line','dot','columns','bars']) {
    for (const emphasis of [['19:00','19:30'],['17:30'],[]]) {
      const slide=show(display,emphasis);
      assert.deepEqual(slide.chart.points,visits);
      const labels=slide.elements.filter(e=>e.bold && visits.some(p=>p.label===e.text)).map(e=>e.text);
      assert.deepEqual(labels,emphasis);
    }
  }
  for (const bad of [['17:30','17:30'],['unknown'],[4],'19:00']) assert.throws(()=>show('line',bad),/emphasis/);
  assert.throws(()=>show('unknown',[]),/无效/);
  assert.throws(()=>compose('高峰',visits,'dot','人','','bars'),/directed/);
  assert.throws(()=>compose('变化',series(['17:30','18:00','19:30']),'line'),/间距/);
  assert.throws(()=>compose('占比',series(['A','B'],[25,35]),'partition','%'),/100%/);
});

test('hourly changes use the observed timestamps and retain exact units, observations and caption', () => {
  const title = '晚间到馆人数在七点达到峰值';
  const caption = '每半小时入馆人次';
  const slide = compose(title, visits, undefined, '人', caption);
  assert.deepEqual(slide, compose(title, visits, 'auto', '人', caption));
  assert.ok(line(slide));
  assert.equal(dots(slide).length, visits.length);
  assert.deepEqual(slide.chart, { points: visits, unit: '人', caption });
  assert.equal(slide.notes, '观察');
  for (const { label, value } of visits) {
    assert.ok(slide.elements.some(e => e.text === label));
    assert.ok(slide.elements.some(e => e.text === value + '人'));
  }
});

test('a trend keyword never invents an ordering across categories or gaps', () => {
  for (const labels of [['18:00','18:30','19:30'], ['周一','周三','周二'], ['Q1','Q2','Q2'], ['A店','B店','C店']]) {
    const points = series(labels);
    const slide = compose('增长趋势', points);
    assert.equal(line(slide), false);
    assert.deepEqual(slide.chart.points, points);
  }
  assert.ok(line(compose('收入趋势', series(['2025Q4', '2026Q1', '2026Q2']))));
  assert.ok(line(compose('入馆趋势', series(['2025-12', '2026-01', '2026-02']))));
  assert.equal(bars(compose('峰值比较', series(['A店','B店','C店']))).length, 3);
});

test('discrete quantities, scores and whole shares have distinct encodings', () => {
  for (const labels of [['17:00–18:00','18:00–19:00','19:00–20:00'], ['上午','下午','晚上'], ['Q1','Q2','Q3']]) {
    const make = display => compose('各时段到馆人数比较', series(labels), display);
    assert.deepEqual(make('auto'), make('columns'));
    assert.equal(bars(make('columns')).length, 0);
  }
  const teams = series(['一组', '二组', '三组'], [10, 35, 55]);
  assert.equal(dots(compose('各组得分', teams, 'auto', '分')).length, 3);
  assert.equal(partition(compose('预算构成', teams, 'auto', '%')).length, 3);
  assert.equal(partition(compose('部分市场份额', teams.slice(1), 'auto', '%')).length, 0);
  assert.equal(partition(compose('多选题占比', teams, 'auto', '%')).length, 0);
});

test('explicit agent choices take precedence, and incompatible requests do not silently change form', () => {
  const title = '入馆人次变化趋势';
  const points = visits.slice(0, 3);
  assert.equal(bars(compose(title, points, 'bars')).length, 3);
  assert.equal(bars(compose(title, points, undefined, '人', '', 'bars')).length, 3);
  assert.equal(dots(compose(title, points, 'dot')).length, 3);
  assert.equal(line(compose(title, points, 'dot')), false);
  assert.equal(line(compose('按时段对比', points, 'line')), true);
  assert.equal(line(compose(title, points, 'columns')), false);
  assert.equal(partition(compose(title, points, 'partition')).length, 3);
  assert.throws(() => compose(title, visits, 'partition'), /canvas/);
  const long = series(Array.from({ length: 8 }, (_, i) => '分别统计各个观察区间' + i), [1,2,3,4,5,6,7,8]);
  assert.throws(() => compose(title, long, 'columns'), /canvas/);
  assert.equal(bars(compose(title, long, 'auto')).length, 8);
});
