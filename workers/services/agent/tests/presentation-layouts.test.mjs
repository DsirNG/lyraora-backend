import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePresentationDeck } from '../.test-build/services/agent-presentation-validation.js';
import { PRESET_LAYOUTS, balanceHeading } from '../.test-build/services/agent-presentation-layouts.js';
import { themeById } from '../.test-build/services/agent-presentation-themes.js';
import { createPresentationTools } from '../.test-build/services/agent-presentation-tool-adapters.js';

const deckOf = (slide, theme = 'wine') => parsePresentationDeck({ title: 'Deck', theme, slides: [slide] });
const slideOf = (slide, theme = 'wine') => deckOf(slide, theme).slides[0];
const textOf = slide => slide.elements.filter(e => e.type === 'text').map(e => e.text);
const wine = themeById('wine');

test('hero compiles a cover with title, kicker, subtitle and meta lines in theme colors', () => {
  const slide = slideOf({ layout: 'hero', title: '2026 年度复盘', kicker: '年度汇报', subtitle: '增长、效率与下一步', bullets: ['主讲：产品组', '2026 年 12 月'] }, 'forest');
  assert.equal(slide.layout, 'canvas');
  assert.equal(slide.background, themeById('forest').palette.background);
  const texts = textOf(slide);
  for (const value of ['2026 年度复盘', '年度汇报', '增长、效率与下一步', '主讲：产品组']) assert.ok(texts.includes(value), value);
  const title = slide.elements.find(e => e.text === '2026 年度复盘');
  assert.ok(title.fontSize >= 40);
  assert.equal(title.bold, true);
  assert.equal(title.color, themeById('forest').palette.foreground);
  assert.equal(title.fontFamily, themeById('forest').fonts.heading);
});

test('agenda numbers the blocks and keeps their headings and bodies', () => {
  const slide = slideOf({ layout: 'agenda', title: '目录', subtitle: '今天讨论三件事', blocks: [
    { heading: '市场回顾', body: '规模与增速' }, { heading: '产品进展', body: '关键里程碑' }, { heading: '下一年计划', body: '目标与投入' }] });
  const texts = textOf(slide);
  assert.deepEqual(texts.filter(t => /^0\d$/.test(t)), ['01', '02', '03']);
  for (const value of ['市场回顾', '产品进展', '下一年计划', '关键里程碑']) assert.ok(texts.includes(value), value);
});

test('stats renders label, value and optional note without boxy shadow cards', () => {
  const slide = slideOf({ layout: 'stats', title: 'Q3 核心指标', kicker: 'FINANCE', subtitle: '增长与效率同步改善', stats: [
    { label: '年度经常性收入', value: '$14.8M', note: '+34% YoY' }, { label: '毛利率', value: '81.4%' }] });
  const texts = textOf(slide);
  for (const value of ['Q3 核心指标', 'FINANCE', '$14.8M', '+34% YoY', '81.4%']) assert.ok(texts.includes(value), value);
  const value = slide.elements.find(e => e.text === '$14.8M');
  assert.equal(value.bold, true);
  assert.ok(value.fontSize >= 24);
  assert.ok(value.fontSize > slide.elements.find(e => e.text === '81.4%').fontSize);
  assert.equal(slide.elements.some(e => e.shadow === true), false);
});

test('steps renders bordered nodes connected by SVG arrows and accents the last step', () => {
  const slide = slideOf({ layout: 'steps', title: '交付流程', blocks: [
    { heading: '调研', body: '访谈目标用户' }, { heading: '定范围', body: '写一页规格' },
    { heading: '构建', body: '按天交付切片' }, { heading: '发布', body: '分批上线' }] });
  const texts = textOf(slide);
  assert.deepEqual(texts.filter(t => /^0\d$/.test(t)), ['01', '02', '03', '04']);
  const accents = slide.elements.filter(e => e.type === 'shape' && e.height === 4 && e.y > 150).map(e => e.fill);
  assert.equal(accents.length, 4);
  assert.equal(accents[0], wine.palette.foreground);
  assert.equal(accents[3], wine.palette.accent);
  assert.equal(slide.elements.filter(e => e.type === 'svg').length, 3);
  assert.ok(textOf(slide).includes('分批上线'));
});

test('compare puts two blocks in clean bordered left and right panels', () => {
  const slide = slideOf({ layout: 'compare', title: '现状与方案', blocks: [
    { heading: '现状', body: '手工整理，重复劳动' }, { heading: '方案', body: '自动生成，可编辑交付' }] });
  const panels = slide.elements.filter(e => e.type === 'shape' && e.height === 380);
  assert.equal(panels.length, 2);
  assert.ok(panels[0].x < panels[1].x);
  for (const value of ['现状', '方案', '自动生成，可编辑交付']) assert.ok(textOf(slide).includes(value), value);
});

test('timeline draws one node and time label per block along the axis', () => {
  const slide = slideOf({ layout: 'timeline', title: '发展历程', blocks: [
    { heading: '2022', body: '种子轮与 v1 上线' }, { heading: '2023', body: '100 家团队' }, { heading: '2024', body: 'A 轮融资' }] });
  const texts = textOf(slide);
  for (const value of ['2022', '2023', '2024', 'A 轮融资']) assert.ok(texts.includes(value), value);
  assert.equal(slide.elements.filter(e => e.type === 'shape' && e.shape === 'ellipse').length, 3);
  const axis = slide.elements.find(e => e.type === 'shape' && e.height === 2 && e.width === 1164);
  assert.ok(axis);
});

test('preset layouts validate their content shape and reject misplaced fields', () => {
  assert.throws(() => deckOf({ layout: 'agenda', title: '目录', blocks: [{ heading: '只有一章', body: '说明' }] }), /agenda 版式需要 2 至 6 个 blocks/);
  assert.throws(() => deckOf({ layout: 'stats', title: '指标' }), /stats 版式需要 1 至 4 个 stats/);
  assert.throws(() => deckOf({ layout: 'stats', title: '指标', stats: [1, 2, 3, 4, 5].map(i => ({ label: 'L' + i, value: String(i) })) }), /stats 版式需要 1 至 4 个 stats/);
  assert.throws(() => deckOf({ layout: 'compare', title: '对比', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }, { heading: 'C', body: '3' }] }), /compare 版式需要恰好 2 个 blocks/);
  assert.throws(() => deckOf({ layout: 'steps', title: '流程', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }] }), /steps 版式需要 3 至 5 个 blocks/);
  assert.throws(() => deckOf({ layout: 'hero', title: '封面', bullets: ['a', 'b', 'c', 'd'] }), /hero 版式最多 3 条 bullets/);
  assert.throws(() => deckOf({ layout: 'steps', title: '流程', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }, { heading: 'C', body: '3' }], elements: [{ type: 'text', x: 0, y: 0, width: 100, height: 50, text: 'x' }] }), /不接受 elements/);
  assert.throws(() => deckOf({ layout: 'agenda', title: '目录', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }], bullets: ['多出来'] }), /不接受 bullets/);
});

test('legacy layouts keep their old behavior and preset layouts default to the navy palette', () => {
  const legacy = slideOf({ layout: 'cover', title: 'Cover', bullets: ['A', 'B'] });
  assert.equal(legacy.layout, 'cover');
  const navySlide = parsePresentationDeck({ title: 'D', slides: [{ layout: 'hero', title: '封面' }] }).slides[0];
  assert.equal(navySlide.background, '#0B192B');
});

test('schema exposes every preset layout and the stats field', () => {
  const create = createPresentationTools({}, async () => {}, undefined, undefined, '汇报').get('create_presentation').definition();
  const props = create.parameters.properties.slides.items.properties;
  for (const name of PRESET_LAYOUTS) assert.ok(props.layout.enum.includes(name), name);
  assert.equal(PRESET_LAYOUTS.length, 19);
  assert.equal(props.table.type, 'object');
  assert.equal(props.stats.type, 'array');
  assert.equal(props.stats.maxItems, 4);
  assert.match(props.layout.description, /stats 指标卡/);
  assert.match(props.layout.description, /briefing 左要点右指标简报/);
  assert.match(props.layout.description, /architecture 外框切口标题系统架构图/);
  assert.match(props.layout.description, /quadrant 十字四象限/);
  assert.match(props.layout.description, /outro 结尾页/);
  assert.match(props.layout.description, /layers 分层架构/);
  assert.match(create.description, /优先用内置复合版式骨架/);
});

test('points lists numbered points in a three-column ledger with hairlines', () => {
  const slide = slideOf({ layout: 'points', title: '三个关键判断', blocks: [
    { heading: '需求已经成熟', body: '搜索量与付费意愿同步上升' },
    { heading: '供给仍然分散', body: '头部玩家市占率不足两成' },
    { heading: '窗口期有限', body: '未来 12 个月是卡位关键' }] });
  const texts = textOf(slide);
  assert.deepEqual(texts.filter(t => /^0\d$/.test(t)), ['01', '02', '03']);
  for (const value of ['三个关键判断', '需求已经成熟', '窗口期有限']) assert.ok(texts.includes(value), value);
  assert.ok(slide.elements.filter(e => e.type === 'shape' && e.height === 1).length >= 3);
});

test('section compiles a divider with kicker, title and subtitle', () => {
  const slide = slideOf({ layout: 'section', kicker: 'PART 01', title: '市场回顾', subtitle: '规模、增速与竞争格局' });
  const texts = textOf(slide);
  assert.ok(texts.includes('PART 01'));
  assert.ok(texts.includes('市场回顾'));
  assert.ok(texts.includes('规模、增速与竞争格局'));
  const title = slide.elements.find(e => e.text === '市场回顾');
  assert.ok(title.fontSize >= 40);
  assert.ok(slide.elements.some(e => e.type === 'shape' && e.fill === wine.palette.accent));
});

test('bars draws one bar per chart point and shows unit and caption', () => {
  const slide = slideOf({ layout: 'bars', title: '季度收入', chart: { unit: 'M', caption: '示例数据，仅作演示', points: [
    { label: 'Q1', value: 3.2 }, { label: 'Q2', value: 4.1 }, { label: 'Q3', value: 6.4 }] } });
  const texts = textOf(slide);
  for (const value of ['Q1', '3.2M', '6.4M', '示例数据，仅作演示']) assert.ok(texts.includes(value), value);
  const bars = slide.elements.filter(e => e.type === 'shape' && e.radius === 3);
  assert.equal(bars.length, 3);
  assert.equal(slide.chart.points.length, 3);
  assert.ok(bars[2].width > bars[0].width);
});

test('quadrant lays out four blocks inside a crosshair 2x2 matrix', () => {
  const slide = slideOf({ layout: 'quadrant', title: 'SWOT 分析', blocks: [
    { heading: '优势', body: '产品迭代快' }, { heading: '劣势', body: '品牌认知弱' },
    { heading: '机会', body: '中端需求增长' }, { heading: '威胁', body: '巨头捆绑销售' }] });
  assert.ok(slide.elements.some(e => e.type === 'shape' && e.width === 1164 && e.height > 300));
  assert.ok(slide.elements.some(e => e.type === 'shape' && e.shape === 'ellipse'));
  assert.ok(textOf(slide).includes('巨头捆绑销售'));
});

test('quote centers on the statement and attribution', () => {
  const slide = slideOf({ layout: 'quote', kicker: '核心观点', title: '工具的价值不在生成，而在可控地重做。', subtitle: '—— 2026 年度复盘' });
  const texts = textOf(slide);
  assert.ok(texts.includes('工具的价值不在生成，而在可控地重做。'));
  assert.ok(texts.includes('—— 2026 年度复盘'));
  assert.ok(texts.includes('“'));
});

test('outro closes the deck and stays separate from the legacy closing layout', () => {
  const slide = slideOf({ layout: 'outro', title: '谢谢', subtitle: '欢迎交流指正', bullets: ['产品与增长组'] });
  assert.equal(slide.layout, 'canvas');
  const texts = textOf(slide);
  for (const value of ['谢谢', '欢迎交流指正', '产品与增长组']) assert.ok(texts.includes(value), value);
  assert.equal(slide.elements.find(e => e.text === '谢谢').align, 'center');
  assert.equal(slideOf({ layout: 'closing', title: 'Thanks' }).layout, 'closing');
});

test('second batch layouts validate their content shape', () => {
  assert.throws(() => deckOf({ layout: 'points', title: '要点', blocks: [{ heading: '只有一条', body: '说明' }] }), /points 版式需要 2 至 5 个 blocks/);
  assert.throws(() => deckOf({ layout: 'quadrant', title: '四象限', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }, { heading: 'C', body: '3' }] }), /quadrant 版式需要恰好 4 个 blocks/);
  assert.throws(() => deckOf({ layout: 'bars', title: '图表' }), /bars 版式需要 chart/);
  assert.throws(() => deckOf({ layout: 'bars', title: '图表', chart: { unit: '', caption: '', points: [{ label: 'A', value: 1 }] } }), /bars 版式需要 chart/);
  assert.throws(() => deckOf({ layout: 'quote', title: '观点', blocks: [{ heading: 'A', body: '1' }] }), /quote 版式只接受/);
  assert.throws(() => deckOf({ layout: 'outro', title: '谢谢', bullets: ['a', 'b', 'c', 'd'] }), /outro 版式最多 3 条 bullets/);
  assert.throws(() => deckOf({ layout: 'section', title: '章节', bullets: ['多余'] }), /section 版式只接受/);
  assert.throws(() => deckOf({ layout: 'points', title: '要点', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }], chart: { unit: '', caption: '', points: [{ label: 'A', value: 1 }] } }), /不接受 chart/);
});

test('layers renders bordered layer strips with chips split from the body', () => {
  const slide = slideOf({ layout: 'layers', title: '系统架构', blocks: [
    { heading: '接入层', body: 'Web 控制台、开放 API、Webhook 接收器' },
    { heading: '服务层', body: '智能体会话、计费、内容生成' },
    { heading: '数据层', body: 'D1、对象存储、队列' }] });
  const texts = textOf(slide);
  for (const value of ['系统架构', '接入层', 'Web 控制台', 'Webhook 接收器', '数据层', '对象存储']) assert.ok(texts.includes(value), value);
  assert.equal(slide.elements.filter(e => e.type === 'shape' && e.width === 1164).length, 3);
  assert.equal(slide.elements.filter(e => e.type === 'shape' && e.fill === wine.palette.background).length, 9);
});

test('layers validates its block count', () => {
  assert.throws(() => deckOf({ layout: 'layers', title: '架构', blocks: [{ heading: '只有一层', body: '模块' }] }), /layers 版式需要 2 至 6 个 blocks/);
  assert.throws(() => deckOf({ layout: 'layers', title: '架构', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }], bullets: ['多余'] }), /layers 版式使用 blocks/);
});

test('canvas elements accept gradient and shadow within bounds', () => {
  const deck = parsePresentationDeck({ title: 'Deck', slides: [{ layout: 'canvas', title: 'Gradient', elements: [
    { type: 'shape', x: 10, y: 10, width: 300, height: 160, fill: '#123456', gradient: ['#112233', '#AABBCC'], gradientAngle: 45, shadow: true },
  ] }] });
  const el = deck.slides[0].elements[0];
  assert.deepEqual(el.gradient, ['#112233', '#AABBCC']);
  assert.equal(el.gradientAngle, 45);
  assert.equal(el.shadow, true);
  assert.throws(() => parsePresentationDeck({ title: 'Deck', slides: [{ layout: 'canvas', title: 'Bad', elements: [
    { type: 'shape', x: 10, y: 10, width: 300, height: 160, gradient: ['#112233'] }] }] }), /元素格式无效/);
  assert.throws(() => parsePresentationDeck({ title: 'Deck', slides: [{ layout: 'canvas', title: 'Bad', elements: [
    { type: 'shape', x: 10, y: 10, width: 300, height: 160, gradientAngle: 999 }] }] }), /元素格式无效/);
});

test('hero crops one owned image to the right without overlapping the title', () => {
  const image = { type: 'image', assetId: 7, x: 0, y: 0, width: 1280, height: 720 };
  const slide = slideOf({ layout: 'hero', title: '年度经营复盘', elements: [image] });
  const photo = slide.elements.find(e => e.type === 'image');
  const title = slide.elements.find(e => e.text === slide.title);
  assert.equal(photo.assetId, 7);
  assert.equal(photo.height, 720);
  assert.ok(title.x + title.width <= photo.x);
  assert.throws(() => slideOf({ layout: 'hero', title: '封面', elements: [image, image] }));
});

test('table compiles headers and rows into editable cells, validates dimensions, and multi-page decks receive subtle folio numbers', () => {
  const deck = parsePresentationDeck({
    title: '仿古图书馆空间提案',
    theme: 'paper',
    slides: [
      { layout: 'hero', title: '封面' },
      { layout: 'section', kicker: 'PART 01', title: '空间秩序与材料策略', subtitle: '以明暗节奏区分篇章' },
      {
        layout: 'table',
        title: '关键空间材料与维护参数',
        kicker: 'MATERIAL SCHEDULE',
        table: {
          headers: ['功能区', '主材选择', '控制重点'],
          rows: [
            ['主阅览室', '暖色木构与吸音灰泥', '桌面照度、声学与防眩光'],
            ['檐廊庭院', '防滑整石与耐候木作', '排水坡度与无障碍连续通行'],
          ],
        },
        takeaway: '最终色号与节点以现场封样为准。',
      },
      { layout: 'outro', title: '结语：以空间保存文脉，以阅读连接当下', subtitle: '让传统气韵成为可持续的日常体验' },
    ],
  });
  assert.equal(deck.slides[1].background, themeById('paper').palette.foreground);
  const tableTexts = textOf(deck.slides[2]);
  for (const cell of ['功能区', '主材选择', '主阅览室', '排水坡度与无障碍连续通行', '03 / 04']) {
    assert.ok(tableTexts.includes(cell), cell);
  }
  assert.equal(balanceHeading('结语：以空间保存文脉，以阅读连接当下', 64, 920), '结语：以空间保存文脉，\n以阅读连接当下');
  const outroTexts = textOf(deck.slides[3]);
  assert.ok(outroTexts.includes('结语：以空间保存文脉，\n以阅读连接当下'));
  assert.throws(() => slideOf({ layout: 'table', title: '错表', table: { headers: ['A', 'B'], rows: [['只有一列']] } }), /列数一致/);
  assert.throws(() => slideOf({ layout: 'points', title: '错放', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }], table: { headers: ['A', 'B'], rows: [['1', '2']] } }), /不接受 table/);
});

test('non-photo hero renders geometric emblem, ghost numeral and bottom metadata dock', () => {
  const slide = slideOf({ layout: 'hero', title: '2026 产品战略', kicker: 'PRODUCT', subtitle: '以编排驱动交付', bullets: ['产品组', '2026 Q4', '内部评审'] }, 'graphite');
  assert.ok(slide.elements.some(e => e.type === 'svg'));
  assert.ok(textOf(slide).includes('2026'));
  assert.ok(textOf(slide).includes('内部评审'));
});

test('new composite layouts (briefing, scorecard, rail, flow, architecture) compile and validate inputs', () => {
  const b = slideOf({ layout: 'briefing', title: '证据先于直觉', blocks: [
    { heading: '现金流托底', body: '近三年自由现金流稳步提升' },
    { heading: '控制下行边界', body: '分阶段投入并设置退出条件' },
  ], stats: [{ label: '胜率假设', value: '55%' }, { label: '盈利增速', value: '5.8%' }] });
  assert.equal(b.elements.filter(e => e.type === 'svg').length, 2);
  assert.ok(textOf(b).includes('55%'));

  const sc = slideOf({ layout: 'scorecard', title: '平台基线指标', stats: [
    { label: '完成率', value: '96%' }, { label: '可用率', value: '99.9%' }, { label: '接入团队', value: '6' },
  ], blocks: [
    { heading: '统一入口', body: '收口高频工作流' },
    { heading: '发布前检核', body: '自动化门禁拦截回归' },
  ] });
  assert.ok(textOf(sc).includes('96%') && textOf(sc).includes('统一入口'));

  const rl = slideOf({ layout: 'rail', title: '投资委员会摘要', table: {
    headers: ['维度', '结论', '动作'],
    rows: [['营收增长', 'CAGR 19.2%', '按基线推进'], ['回款周期', '108 天偏慢', '下调估值 11.5%']],
  }, stats: [{ label: '建议估值', value: '$420M', note: '较报价折让 11.5%' }] });
  assert.ok(textOf(rl).includes('$420M') && textOf(rl).includes('下调估值 11.5%'));

  const fl = slideOf({ layout: 'flow', title: '改造前的工作断点', blocks: [
    { heading: '你说需求', body: '做一份介绍 PPT' },
    { heading: '模型回答', body: '输出文本与代码' },
    { heading: '人工拼装', body: '反复复制粘贴' },
  ], bullets: ['不会动手操作文件', '经验无法沉淀复用', '缺少质量验收闭环'] });
  assert.equal(fl.elements.filter(e => e.type === 'svg').length, 2);
  assert.ok(textOf(fl).includes('缺少质量验收闭环'));

  const ar = slideOf({ layout: 'architecture', kicker: 'RUNTIME BOUNDARY', title: '四层协作边界', blocks: [
    { heading: 'Skill', body: '沉淀领域方法' },
    { heading: 'Agent', body: '理解目标并调用工具' },
    { heading: 'Harness', body: '保障权限与验证门禁' },
  ] });
  assert.equal(ar.elements.filter(e => e.type === 'svg').length, 2);
  assert.ok(textOf(ar).includes('RUNTIME BOUNDARY'));

  assert.throws(() => deckOf({ layout: 'briefing', title: '缺指标', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }] }), /briefing 版式/);
  assert.throws(() => deckOf({ layout: 'rail', title: '缺侧栏', table: { headers: ['A', 'B'], rows: [['1', '2']] } }), /rail 版式/);
  assert.throws(() => deckOf({ layout: 'flow', title: '缺结论', blocks: [{ heading: 'A', body: '1' }, { heading: 'B', body: '2' }, { heading: 'C', body: '3' }] }), /flow 版式/);

  const paperSection = slideOf({ layout: 'section', kicker: 'PART 01', title: '章节过渡' }, 'paper');
  const kickerEl = paperSection.elements.find(e => e.text === 'PART 01');
  assert.notEqual(kickerEl.color, themeById('paper').palette.accent);
});

test('chapter markers respect the supplied ordinal, never infer a chapter from a year, date or statistic', () => {
  const divider = kicker => slideOf({ layout: 'section', kicker, title: '先延长一层阅览区的开放时间' }, 'paper');
  for (const [kicker, expected] of [['第二部分 / 试点方案', '02'], ['第十二章', '12'], ['第二十节', '20'],
    ['第三十一讲', '31'], ['CHAPTER 7', '07'], ['PART 03', '03'], ['04 / 方案', '04']]) {
    const slide = divider(kicker);
    const marker = slide.elements.find(e => e.text === expected);
    const title = slide.elements.find(e => e.text === slide.title);
    assert.ok(marker && title && marker.x + marker.width < title.x, kicker);
    assert.ok(textOf(slide).includes(kicker));
  }
  for (const kicker of ['2026 试点方案', 'Q3', '12/28', '30% 增长', '试点方案', '']) {
    assert.equal(textOf(divider(kicker)).some(t => /^\d+$/.test(t)), false, kicker);
  }
});

test('artwork follows subject and keeps untrusted copy outside SVG with no invented metadata', () => {
  const art = ['城市图书馆 <example>', '城市更新', '软件协作', '年度复盘'].map(title => {
    const slide = slideOf({ layout: 'hero', title });
    const graphic = slide.elements.find(e => e.type === 'svg');
    const heading = slide.elements.find(e => e.text === title);
    assert.ok(graphic && heading && heading.x + heading.width < graphic.x);
    assert.doesNotMatch(graphic.svg, /example/);
    assert.deepEqual(textOf(slide), [title]);
    return graphic.svg;
  });
  assert.equal(new Set(art).size, art.length);
});

test('scorecard metrics align on a common baseline and explanations fill the lower half', () => {
  const stats = [{ label: '晚间到馆占比', value: '36%' }, { label: '平均停留时间', value: '48 分钟' }, { label: '闭馆时间', value: '20:00' }];
  const blocks = [{ heading: '等候座位', body: '靠窗座位在七点前后坐满，临时到馆的读者需要等待。' },
    { heading: '集中还书', body: '晚间增设自助还书点，可以让借阅服务与阅览区分开运营。' }];
  const slide = slideOf({ layout: 'scorecard', title: '晚间入馆', stats, blocks });
  const at = value => slide.elements.find(e => e.text === value);
  assert.equal(new Set(stats.map(s => at(s.value).y + at(s.value).height)).size, 1);
  assert.equal(new Set(stats.map(s => at(s.value).fontSize)).size, 1);
  for (const block of blocks) {
    const body = at(block.body);
    assert.ok(body.y > 420 && body.fontSize >= 20 && body.fontSize * block.body.length <= body.width);
  }
});

test('flow keeps native text and arrows, with a single conclusion strip instead of boxed steps', () => {
  const blocks = ['通知', '分区', '登记'].map(heading => ({ heading, body: heading + '说明' }));
  const bullets = ['保障通行', '值守安排'];
  const slide = slideOf({ layout: 'flow', title: '闭馆流程', blocks, bullets });
  const panels = slide.elements.filter(e => e.type === 'shape' && e.width >= 180 && e.height >= 100);
  assert.equal(panels.length, 1);
  assert.equal(slide.elements.filter(e => e.type === 'svg').length, 2);
  for (const item of [...blocks.flatMap(b => [b.heading, b.body]), ...bullets]) assert.ok(textOf(slide).includes(item));
  for (const item of bullets) {
    const label = slide.elements.find(e => e.text === item);
    assert.ok(Math.abs(label.y + label.height / 2 - panels[0].y - panels[0].height / 2) <= 1);
  }
});

test('rail centers a single key figure against the table and keeps the note readable', () => {
  const table = { headers: ['观察项', '记录方式'], rows: [['座位', '巡查'], ['人力', '排班表'], ['反馈', '问卷']] };
  const stats = [{ label: '建议试点周期', value: '8 周', note: '第四周安排中期复盘' }];
  const slide = slideOf({ layout: 'rail', title: '复盘标准', table, stats });
  const at = value => slide.elements.find(e => e.text === value);
  assert.ok(at('8 周').fontSize >= 60);
  assert.ok(at('8 周').y > at('座位').y && at('8 周').y < at('反馈').y);
  assert.ok(at('8 周').y + at('8 周').height < at('第四周安排中期复盘').y);
});
