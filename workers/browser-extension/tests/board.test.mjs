import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readVisibleBoard, initBoard} from '../board.js';

function read(red, {hidden=false, dialog=false, heading='热搜榜', path, rank='2'}={}) {
  const location = new URL(red ? 'https://www.xiaohongshu.com/explore' : 'https://www.zhihu.com/hot');
  if (path) location.pathname = path;
  const el = innerText => ({innerText,checkVisibility:()=>true,getBoundingClientRect:()=>({left:0,right:50,top:10,bottom:30,width:50,height:20})});
  const row = {querySelector(selector){
    if (selector.startsWith('a[')) return new URL('https://www.zhihu.com/question/123?extra=ignored');
    if (selector.includes('rank')) return el(rank);
    return hidden ? null : el('AI   新闻');
  }};
  const root = {querySelectorAll:selector=>selector.startsWith('h2') ? [el(heading)] : [row,row]};
  const document = {visibilityState:'visible',querySelector:()=>root,querySelectorAll:selector=>selector.startsWith('dialog') ? (dialog?[el('login')]:[]) : [root]};
  return runInNewContext(`(${readVisibleBoard})()`,{document,location,innerWidth:100,innerHeight:100});
}

test('Zhihu keeps canonical question links and deduplicates visible ranks',()=>{
  const data = read(false);
  assert.equal(data.items.length,1);
  assert.equal(data.items[0].url,'https://www.zhihu.com/question/123');
  assert.equal(data.items[0].title,'AI 新闻');
  assert.equal(read(false,{path:'/following'}),null);
});
test('Xiaohongshu requires an explicit chart, visible titles and ranks, not recommendations',()=>{
  assert.equal(read(true).items[0].rank,2);
  assert.equal(read(true).items[0].url,undefined);
  for(const options of [{heading:'猜你喜欢'},{hidden:true},{dialog:true},{rank:'热'}]) assert.equal(read(true,options),null);
});
test('preview requires an explicit action, and only confirmation opens the draft',async t=>{
  const nodes = {}, opened = [];
  globalThis.document = {getElementById:id=>nodes[id]??={}};
  globalThis.window = {close(){}};
  globalThis.chrome = {tabs:{query:async()=>[{id:2,url:'https://www.zhihu.com/hot'}],create:async args=>opened.push(args.url)},scripting:{executeScript:async()=>[{result:read(false)}]}};
  t.after(()=>{delete globalThis.chrome;delete globalThis.document;delete globalThis.window;});
  initBoard(()=> 'zh')();
  assert.equal(nodes.useBoard.hidden,true);
  await nodes.previewBoard.onclick();
  assert.match(nodes.boardResult.textContent,/AI 新闻/);
  assert.equal(opened.length,0);
  await nodes.useBoard.onclick();
  assert.ok(opened[0].startsWith('https://lyraora.com/app#topic-board='));
  assert.equal(new URL(opened[0]).search,'');
});
