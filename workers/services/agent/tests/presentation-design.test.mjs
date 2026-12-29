import test from 'node:test';
import assert from 'node:assert/strict';
import { createPresentationTools, presentationTopicBrief } from '../.test-build/services/agent-presentation-tool-adapters.js';
import { designReview, presentationCollisions } from '../.test-build/services/agent-presentation-design.js';

test('PPT cache keeps the create schema fixed across topics, with trusted style hints in the suffix', () => {
  const schema=topic=>createPresentationTools({},async()=>{},undefined,undefined,topic,{},true)
    .get('create_presentation').definition();
  for (const topic of ['狗粮','数学课件','科技产品介绍','极简设计']) {
    assert.deepEqual(schema(topic),schema('季度财报'));
  }
  assert.match(presentationTopicBrief('数学课件'),/独立练习/);
  assert.match(presentationTopicBrief('科技产品介绍'),/studio/);
  assert.match(presentationTopicBrief('季度财报'),/ledger/);
  assert.doesNotMatch(presentationTopicBrief('狗粮 SECRET'),/SECRET/);
});

test('art direction is scoped to each request and never echoes user input', () => {
  const brief = text => createPresentationTools({}, async()=>{}, undefined, undefined, text)
    .get('create_presentation').definition().description;
  assert.match(brief('狗粮'), /燕麦白/);
  assert.match(brief('潮流狗粮'), /波普拼贴/);
  assert.doesNotMatch(brief('季度财报 SECRET'), /燕麦白|SECRET/);
});
test('review identifies adjacent repeats and small print without changing the deck', () => {
  const slide = {layout:'canvas',elements:[{type:'text',x:10,y:10,width:500,height:100,text:'a'.repeat(60),fontSize:16}]};
  const deck = {slides:[slide,slide,slide]};
  const before = JSON.stringify(deck);
  assert.match(designReview(deck).join(), /长段小字.*第1至3页/);
  assert.equal(JSON.stringify(deck),before);
  assert.deepEqual(designReview({slides:[{layout:'cover'},{layout:'chart'},{layout:'closing'}]}),[]);
});

const label = (text, options = {}) => ({
  type: 'text', text, x: 80, y: 150, width: 1100, height: 120, fontSize: 56, bold: true, ...options,
});
const canvas = (...elements) => ({ layout: 'canvas', title: '试点方案', elements });

test('colliding titles take priority over advisory notes even late in a deck', () => {
  const slide = canvas(label('图书馆延长开放时间'), label('自习区试点八周计划'));
  const before = structuredClone(slide);
  const sparse = canvas(label('A'.repeat(48), { fontSize: 16 }));
  const deck = {title:'图书馆', slides:[...Array(7).fill(sparse), slide]};
  assert.deepEqual(presentationCollisions(deck), [{page: 8, element: 1, other: 2, kind: 'overlap'}]);
  const notes = designReview(deck);
  assert.match(notes[0], /^第8页元素1与元素2文字重叠.*错开/);
  assert.equal(notes.length, 6);
  assert.deepEqual(slide, before);
});

test('collision detection checks occupied lines, alignment, wrapping and drawing order', () => {
  const text = label('第一行\n第二行', { fontSize: 40, align: 'right' });
  const right = label('读者', { x: 1100, y: 204, fontSize: 40, width: 80, height: 60 });
  const cover = { type: 'shape', shape: 'rect', x: 1000, y: 196, width: 185, height: 70, fill: '#FFFFFF' };
  const deck = { slides: [
    canvas(label('左', {fontSize: 40}), text, right),
    canvas(text, cover),
    canvas(label('到馆人次分布', { width: 120, fontSize: 40 }), label('人数', { y: 204, fontSize: 40 })),
    canvas(label('Decision', {align: 'center'}), label('Summary', {align: 'center', y: 163})),
    canvas(right, {...cover, shape: 'ellipse', height: 112, y: 176}),
  ] };
  assert.deepEqual(presentationCollisions(deck), [
    {page: 1, element: 2, other: 3, kind: 'overlap'},
    {page: 2, element: 1, other: 2, kind: 'occluded'},
    {page: 3, element: 1, other: 2, kind: 'overlap'},
    {page: 4, element: 1, other: 2, kind: 'overlap'},
    {page: 5, element: 1, other: 2, kind: 'occluded'},
  ]);
  assert.match(designReview(deck)[1], /第2页元素1的文字被元素2遮挡.*下层/);
});

test('large text frames, quiet watermarks, outlines and backgrounds do not count as occlusion', () => {
  const panel = { type: 'shape', x: 50, y: 100, width: 1180, height: 450, fill: '#112233' };
  const title = label('借阅时间', { height: 300, color: '#FFFFFF' });
  const outline = { ...panel, stroke: '#008877', fill: undefined };
  const deck = {slides: [
    canvas(panel, title, label('说明', {align: 'right'}), label('附录', {align: 'center'})),
    canvas(title, label('下一行', { y: 240 }), outline, { ...panel, opacity: .15 }),
    canvas(label('2026', {opacity: .08, fontSize: 120, height: 180}), title, label('隐藏', {opacity: 0})),
    canvas(title, {...panel, shape:'line'}, {...panel, type: 'svg'}),
    canvas(label('左\n', {fontSize: 40}), label('第二行', { y: 204, fontSize: 40 })),
    canvas(label('角', {fontSize: 22}), {...panel, shape: 'ellipse'}),
  ]};
  assert.deepEqual(presentationCollisions(deck), []);
});

test('intentional paper textures and consistent backgrounds with varied compositions stay quiet', () => {
  const deck = { title: '视觉手册', slides: Array.from({length: 6}, (_, i) => ({
    ...canvas(label('阅读', {y: i * 70})), background: '#94DCFF',
  })) };
  assert.deepEqual(designReview(deck), []);
  deck.slides[0].background = '#F3E3C9';
  assert.deepEqual(designReview(deck, '复古羊皮纸风格'), []);
});

import { AgentToolRouter } from '../.test-build/services/agent-tool-router.js';
import { isPresentationRequest } from '../.test-build/services/agent-context-manager.js';
import { parsePresentationDeck } from '../.test-build/services/agent-presentation-validation.js';

test('a lesson request activates presentations without a PPT keyword', () => {
  const topic = '请写一个五年级数学课件';
  const tools = [...createPresentationTools({}, async()=>{}, undefined, undefined, topic).values()].map(t=>t.definition());
  const router = new AgentToolRouter(tools, topic);
  const create = router.visible().find(t=>t.name==='create_presentation');
  assert.match(create.description, /独立练习/);
  assert.doesNotMatch(create.description, /单句停顿交替/);
  assert.ok(isPresentationRequest([{role:'user',content:topic}]));
  assert.ok(isPresentationRequest([{role:'user',content:'Build lesson slides'}]));
  assert.equal(isPresentationRequest([{role:'user',content:'解方程'}]), false);
});
test('teaching steps become editable text and survive revision without a special renderer', () => {
  const palette = {background:'#FAFAFA',foreground:'#111111',accent:'#113344',surface:'#eeeeee',muted:'#363636'};
  const slide = {title:'异分母加法',layout:'lesson',notes:'请学生验证',takeaway:'先通分',
    blocks:[{heading:'通分',body:'1/2 = 3/6'},{heading:'相加',body:'3/6 + 1/6 = 4/6'}]};
  const deck = parsePresentationDeck({title:'数学课件',slides:[slide],palette});
  assert.equal(deck.slides[0].layout,'canvas');
  assert.equal(deck.slides[0].background,palette.background);
  assert.equal(deck.slides[0].notes,slide.notes);
  assert.ok(deck.slides[0].elements.some(e=>e.text===slide.blocks[1].body));
  assert.deepEqual(parsePresentationDeck(deck),deck);
  for (const props of [{blocks:[]},{bullets:['do not drop']},{elements:[{type:'image',assetId:1,x:0,y:0,width:100,height:100}]}])
    assert.throws(()=>parsePresentationDeck({title:'test',slides:[{...slide,...props}]}),/lesson/);
});
test('review flags sparse teaching slides but exempts diagrams and covers', () => {
  const slide = {layout:'canvas', elements:[{type:'text',text:'短句',x:0,y:0,width:400,height:100}]};
  const diagram = {layout:'canvas', elements:[{type:'svg',x:10,y:20,width:700,height:360}]};
  const deck = {title:'加法',slides:[slide,slide,diagram]};
  assert.deepEqual(designReview(deck),[]);
  const findings = designReview(deck,'小学课件');
  assert.equal(findings.length,1);
  assert.match(findings[0],/第2页课件/);
});

test('review flags muddy yellow backgrounds, flat typography scale, box-slop and monotonous decks', () => {
  const boxSlide = {
    layout: 'canvas',
    background: '#F3E3C9',
    elements: [
      { type: 'shape', x: 60, y: 200, width: 320, height: 220, fill: '#E5D5BE' },
      { type: 'shape', x: 420, y: 200, width: 320, height: 220, fill: '#E5D5BE' },
      { type: 'text', x: 60, y: 40, width: 600, height: 40, text: '标题偏小', fontSize: 28 },
      { type: 'text', x: 60, y: 100, width: 600, height: 40, text: '副标题', fontSize: 24 },
      { type: 'text', x: 60, y: 160, width: 600, height: 40, text: '正文说明', fontSize: 22 },
    ],
  };
  const cover = { layout: 'canvas', background: '#F3E3C9', elements: [{ type: 'text', x: 60, y: 100, width: 600, height: 80, text: '封面', fontSize: 64 }] };
  const findings = designReview({ title: '测试', slides: [cover, boxSlide, boxSlide, boxSlide, boxSlide, boxSlide] }).join('\n');
  assert.match(findings, /标题偏小|级差/);
  assert.match(findings, /纯矩形框/);
  assert.match(findings, /偏暗发黄/);
});

import { parseBrief, parseCritique, shotInput, referencesFor, paletteReview } from '../.test-build/services/agent-presentation-art.js';
import { directPresentation } from '../.test-build/services/agent-presentation-director.js';
test('direction keeps one visual identity and assigns real shot sizes with safe reference IDs',()=>{
 const art={style:'matte ceramic surfaces, soft window light'};
 const first=shotInput({prompt:'room with a bright ivory wall for dark type',framing:'spread'},art);
 assert.match(first.prompt,/bright ivory wall/);
 assert.doesNotMatch(first.prompt,/in shade|darken the left/i);
 const second=shotInput({prompt:'person',framing:'portrait',matchReference:true},{...art,firstAsset:72});
 assert.equal(first.aspect_ratio,'16:9');
 assert.equal(second.aspect_ratio,'4:5');
 assert.deepEqual(second.reference_asset_ids,[72]);
 for (const shot of [first,second]) assert.ok(shot.prompt.includes(art.style));
 assert.ok(!first.reference_asset_ids);
 assert.equal(parseBrief('{}'),undefined);
 assert.equal(parseBrief('{"frames":[],"style":"matte"}').style,'matte');
 assert.equal(parseCritique('{"issues":[{"page":3,"defect":"crop","fix":"move"}]}',2),undefined);
 assert.equal(parseCritique('{"issues":[',2),undefined);
 assert.deepEqual(parseCritique('{"issues":[]}',2),[]);
 assert.notDeepEqual(referencesFor('经营分析'),referencesFor('空间设计'));
});
test('directed cover uses light theme ink over the darker overlay and preserves interior colors', () => {
  const image = {type:'image', assetId:72, x:0, y:0, width:1280, height:720};
  const slide = {layout:'directed', title:'城市图书馆', kicker:'概念方案', subtitle:'开放与静读', takeaway:'城市客厅', elements:[image]};
  const palette = {background:'#F5F2EB', foreground:'#302136', muted:'#695863', accent:'#813644', surface:'#FCF9F3'};
  for (const options of [{palette}, {theme:'navy'}]) {
    const deck = directPresentation({...options, title:'图书馆提案', slides:[slide, slide]});
    const [cover, interior] = deck.slides;
    const {foreground, background, muted} = deck.palette;
    const [ink, overlay] = options.palette ? [background, foreground] : [foreground, background];
    assert.equal(cover.elements.find(e => e.type === 'shape').fill, overlay);
    assert.deepEqual(cover.elements.filter(e => e.type === 'text').map(e => e.color), [ink, ink, ink, ink]);
    assert.equal(interior.elements.find(e => e.text === slide.title).color, foreground);
    assert.equal(interior.elements.find(e => e.text === slide.subtitle).color, muted);
    assert.deepEqual(paletteReview(deck), []);
  }
});
test('semantic partition keeps area labels and falls back for non-additive comparisons',()=>{
 const chart={unit:'㎡',caption:'示意',points:[{label:'A',value:60},{label:'B',value:40}]};
 const make=title=>directPresentation({title,slides:[{title,layout:'directed',chart}]}).slides[0];
 assert.ok(make('面积分配').elements.some(e=>e.text==='60㎡'));
 assert.ok(make('面积分配').elements.some(e=>e.height===152&&e.width===693));
 assert.ok(make('独立对比').elements.some(e=>e.radius===3));
});

import {inspectPreviews,paletteFromModel,presentationImageData} from '../.test-build/services/agent-presentation-art.js';
test('review batches preserve original page numbers, exclude unreadable pages and stop on truncated responses', async()=>{
 const previews = Array.from({length:5},(_,i)=>({id:i+1,size:3*1024*1024,contentType:'image/png'}));
 const seen=[];
 const result=await inspectPreviews(previews,async id=>id===1 ? null : {bytes:new Uint8Array(3*1024*1024),contentType:'image/png'},async files=>{
   seen.push(files.map(f=>f.id));
   return seen.length===1 ? '{"issues":[{"page":1,"defect":"clipped","fix":"move"}]}' : '{"issues":';
 });
 assert.deepEqual(seen,[[2],[3]]);
 assert.deepEqual(result,{covered:[2],issues:[{page:2,defect:'clipped',fix:'move'}]});
});
test('art image transfer preserves binary chunks and five safe palette slots',()=>{
 const bytes=Uint8Array.from({length:25701},(_,i)=>i%256);
 assert.equal(presentationImageData({bytes,contentType:'image/png'}),'data:image/png;base64,'+Buffer.from(bytes).toString('base64'));
 assert.equal(presentationImageData({bytes,contentType:'image/svg+xml'}),undefined);
 const palette={background:'#eeeeee',foreground:'#111111',muted:'#333333',accent:'#663322',surface:'#fafafa'};
 assert.deepEqual(paletteFromModel(JSON.stringify({...palette,extra:'ignore'})),palette);
 const muddy=paletteFromModel(JSON.stringify({background:'#E8D9C2',foreground:'#30241B',muted:'#665444',accent:'#8A4B2D',surface:'#E5D5BE'}));
 assert.equal(muddy.surface,'#FFFFFF');
 assert.notEqual(muddy.background,'#E8D9C2');
 assert.equal(paletteFromModel('{"background":"bad"}'),undefined);
});

test('strategy review spots text grids despite minor shifts, hairlines and tiny badges', () => {
  const slides = Array.from({length:5},(_,i)=>({
    ...canvas(label('战略主题',{y:20,height:85}),...[64,474+i*15,884+i*30].map(x=>label('客户需求',{x,width:230,y:225,fontSize:24})),
      {type:'shape',shape:'line',x:64,y:400,width:1150,height:1},
      {type:'svg',x:10,y:10,width:36,height:36},
      {type:'image',x:1279,y:20,width:720,height:600},
      {type:'svg',x:64,y:350,width:900,height:300,opacity:0}),
    title:i===3?'三阶段推进':'主题'
  }));
  const deck={title:'战略规划',slides};
  assert.match(designReview(deck).join(), /全稿有5页.*第4页.*SVG.*文字分栏重复/);
  for (const topic of ['保持原模板','只用文字','不加配图','text only','no images']) assert.deepEqual(designReview(deck,topic),[]);
  for(const [i,slide] of slides.entries()) slide.elements.push({type:i%2?'svg':'image',x:30+i*70,y:300,width:600,height:280});
  assert.deepEqual(designReview(deck),[]);
});

test('ordinary presentations include actionable SVG guidance even with no paid tools', () => {
  const tools=createPresentationTools({},async()=>{},undefined,undefined,'战略规划PPT',{},true);
  assert.equal(tools.has('prepare_presentation_image'),false);
  assert.match(tools.get('create_presentation').definition().description,/type=svg.*可编辑text/);
});

test('a custom footer above the bottom margin does not receive another page number', () => {
  const footer=label('02 / 03',{x:1080,y:661,width:130,height:28,fontSize:17});
  const deck=parsePresentationDeck({ title:'战略规划', slides:[
    {layout:'cover',title:'封面'},canvas(label('客户价值'),footer),canvas(label('关键能力')),
  ]});
  assert.deepEqual(deck.slides[1].elements.map(e=>e.text),['客户价值','02 / 03']);
  assert.equal(deck.slides[2].elements.at(-1).text,'03 / 03');
});
