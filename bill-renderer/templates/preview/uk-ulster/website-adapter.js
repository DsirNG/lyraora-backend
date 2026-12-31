/* Website bridge for the uploaded Ulster native v1 native text/vector mother. */
(function () {
  'use strict';
  const fontStyle=document.createElement('style');
  fontStyle.textContent="@font-face{font-family:Ulster-CJK;src:url('../../assets/fonts/uk-pdf/NotoSansSC-Regular.ttf') format('truetype');font-weight:400;font-display:swap}.page .t{font-family:RW,Ulster-CJK,Arial,sans-serif}";
  document.head.appendChild(fontStyle);
  const LEGACY = 'zdxt_uk-ulster_pages_v1', MIGRATED = 'ulster-legacy-reviewed-v1';
  const originalRender = render, originalSave = save, originalAfterChange = afterChange;
  const originalCapture = capture;
  const seedLogo = document.getElementById('seed').content.querySelector('img.logo').getAttribute('src');
  const allowedStyles = new Set(['left','top','right','bottom','width','height','font-size','font-family','font-weight','line-height','white-space','text-align','color','background','background-color','border','border-top','border-bottom','border-left','border-right']);
  let pendingNotice = '';
  let booted = false, resetting = false, editing = null, composing = false;
  let fieldsCache = [], ids = new WeakMap();
  function plain(n) { return n.innerText.replace(/\r/g, ''); }
  function cleanHTML(html) {
    const root = document.createElement('template'); root.innerHTML = String(html);
    function clean(parent) {
      for (const n of Array.from(parent.children)) {
        if (!['DIV','IMG','B','STRONG','BR','SPAN'].includes(n.tagName) || n.classList.contains('zdxt-sheet-wm')) { n.remove(); continue; }
        const cls = Array.from(n.classList).filter(c => ['t','b','ln','sh','logo','box','box2','box3','bn','c'].includes(c)).join(' ');
        const styles = [];
        for (const k of Array.from(n.style)) {
          const value = n.style.getPropertyValue(k);
          if(k === 'font-family' && !/^(?:Arial|RW)(?:\s*,\s*(?:sans-serif|Arial|Ulster-CJK))*$/i.test(value))continue;
          if (allowedStyles.has(k) && /^[\w\s.,()%#\-+]+$/.test(value) && !/url|expression|behavior/i.test(value)) styles.push(k + ':' + value);
        }
        const src = n.getAttribute('src');
        for (const a of Array.from(n.attributes)) n.removeAttribute(a.name);
        if (cls) n.className = cls;
        if (styles.length) n.setAttribute('style', styles.join(';'));
        if(n.style.fontFamily.startsWith('Arial'))n.style.fontFamily='Arial,Ulster-CJK,sans-serif';
        if (n.tagName === 'IMG') {
          if (src !== seedLogo && src !== 'assets/logo.png') { n.remove(); continue; }
          n.src = src;
        }
        clean(n);
      }
    }
    clean(root.content); return root.innerHTML;
  }
  function cleanPages(pages) {
    if (!Array.isArray(pages) || !pages.length || pages.length > 100) throw new Error('invalid pages');
    return pages.map(p => {
      if (!p || typeof p.html !== 'string' || p.html.length > 1000000 || !/^assets\/source\/p[1-5]\.jpg$/.test(p.src)) throw new Error('invalid page');
      return {src:p.src, html:cleanHTML(p.html)};
    });
  }
  function state() {
    return {v:VER, pages:Array.from(pagesEl.querySelectorAll('.pwrap')).map(w => ({src:w.dataset.src, html:cleanHTML(w.querySelector('.page').innerHTML)}))};
  }
  function notify() { window.dispatchEvent(new Event('ZDXT_TEMPLATE_CHANGED')); }
  function refresh() {
    ids = new WeakMap(); fieldsCache = [];
    pagesEl.querySelectorAll('.pwrap').forEach((w, page) => {
      w.querySelectorAll('.page .t').forEach((n, index) => {
        const id = fieldsCache.length;
        ids.set(n, id); fieldsCache.push({id, node:n, page:page + 1, index});
      });
    });
  }
  function persist() {
    clearTimeout(saveTimer);
    if (resetting || !booted || !pagesEl.children.length) return;
    try { localStorage.setItem(KEY, JSON.stringify(state())); document.getElementById('status').textContent = pendingNotice || '已保存'; }
    catch (_) { document.getElementById('status').textContent = '保存失败：浏览器存储空间不足，请先导出或备份'; }
  }
  pagesEl.removeEventListener('input', originalSave);
  save = persist;
  render = function (list) { originalRender(cleanPages(list)); refresh(); notify(); };
  afterChange = function () { originalAfterChange(); refresh(); notify(); };
  function setText(n, value) {
    value = String(value).replace(/\r/g, '');
    const old = plain(n);
    if (old === value) return;
    // Keep untouched inline bold spans when changing a substring on the workbench.
    if (!/[\n]/.test(old + value) && !n.querySelector('br,div')) {
      const walker = document.createTreeWalker(n, NodeFilter.SHOW_TEXT), leaves = [];
      while (walker.nextNode()) leaves.push(walker.currentNode);
      if (leaves.length) {
        let start=0, end=0;
        while (start < old.length && start < value.length && old[start] === value[start]) start++;
        while (end < old.length-start && end < value.length-start && old[old.length-1-end] === value[value.length-1-end]) end++;
        function point(offset) { for (const t of leaves) { if (offset <= t.length) return [t,offset]; offset -= t.length; } return [leaves.at(-1), leaves.at(-1).length]; }
        const range = document.createRange(); range.setStart(...point(start)); range.setEnd(...point(old.length-end));
        range.deleteContents(); range.insertNode(document.createTextNode(value.slice(start, value.length-end))); n.normalize(); return;
      }
    }
    n.replaceChildren(); value.split('\n').forEach((line,i) => { if(i)n.appendChild(document.createElement('br')); n.appendChild(document.createTextNode(line)); });
  }
  function finish(revert) {
    if (!editing) return;
    const session = editing; editing = null;
    if (revert) session.node.innerHTML = session.html;
    session.node.classList.remove('zdxt-field-active');
    if (document.activeElement === session.node) session.node.blur();
    persist();
  }
  function clearVisual() {
    finish(false);
    pagesEl.querySelectorAll('.pwrap.active').forEach(w => w.classList.remove('active'));
    // Keep activeWrap: native "current page" exports must still target this page.
  }
  function focusField(id) {
    const f = fieldsCache[Number(id)]; if (!f) return false;
    clearVisual(); activeWrap=f.node.closest('.pwrap');
    f.node.scrollIntoView({block:'center'});
    // A sidebar focus only scrolls the paper; keyboard focus stays in the sidebar.
    return true;
  }
  function emit(n) {
    const id=ids.get(n); if (id == null) return;
    window.dispatchEvent(new CustomEvent('ZDXT_NATIVE_FIELD_EDITED', {detail:{idx:id, value:plain(n)}}));
  }
  pagesEl.addEventListener('focusin', e => {
    const n=e.target.closest('.t'); if (!n) return;
    if (!editing || editing.node !== n) { finish(false); editing={node:n,html:n.innerHTML}; }
    n.classList.add('zdxt-field-active');
    window.dispatchEvent(new CustomEvent('ZDXT_NATIVE_FIELD_FOCUS', {detail:{idx:ids.get(n)}}));
  });
  pagesEl.addEventListener('compositionstart', () => { composing=true; });
  pagesEl.addEventListener('compositionend', e => { composing=false; const n=e.target.closest('.t'); if(n)emit(n); persist(); });
  pagesEl.addEventListener('input', e => { const n=e.target.closest('.t'); if(n && !composing)emit(n); persist(); });
  pagesEl.addEventListener('paste', e => {
    const n=e.target.closest('.t'); if(!n || !e.clipboardData)return;
    e.preventDefault(); document.execCommand('insertText',false,e.clipboardData.getData('text/plain')); persist(); emit(n);
  });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('.t') && !e.target.closest('button,input,select,textarea')) clearVisual(); }, true);
  pagesEl.addEventListener('click', e => { if(!e.target.closest('.t,button'))clearVisual(); });
  document.addEventListener('keydown', e => { if(e.key==='Escape' && !composing){e.preventDefault();const n=editing?.node;finish(true);if(n)emit(n);clearVisual();} });
  pagesEl.addEventListener('focusout', e => { if(editing?.node === e.target && !composing){ finish(false); emit(e.target); } });
  window.addEventListener('pagehide',persist);
  window.addEventListener('blur', () => { if(!composing)clearVisual(); else persist(); });
  capture = async function(sec) {
    finish(false);
    const canvas = await originalCapture(sec);
    return typeof window.ZDXT_DECORATE_EXPORT_CANVAS === 'function' ? window.ZDXT_DECORATE_EXPORT_CANVAS(canvas) : canvas;
  };
  function resetDraft() {
    resetting=true; clearTimeout(saveTimer);
    try { localStorage.setItem(MIGRATED,'1'); localStorage.removeItem(KEY); } catch (_) {}
  }
  document.getElementById('resetBtn').onclick = () => { if(confirm('恢复最新 Ulster 原始五页？仅清除本模板当前草稿，旧版备份不会删除。')) {resetDraft();location.reload();} };
  function hash(s) { let h=2166136261; for(const c of String(s).replace(/\s+/g,' ').trim()) h=Math.imul(h ^ c.charCodeAt(0),16777619);return h>>>0; }
  function migrateLegacy() {
    if(localStorage.getItem(MIGRATED))return '';
    const raw=localStorage.getItem(LEGACY); if(!raw)return '';
    let imported=0, skipped=0;
    try {
      const old=JSON.parse(raw), map=window.ZDXT_ULSTER_LEGACY_MAP;
      if(!map || !Array.isArray(old.pages) || !old.pages.length || old.pages.length>100)throw Error('unknown old draft');
      // Validate the entire old book before changing the displayed pages.
      for(const page of old.pages) {
        if(!page || !Number.isInteger(page.ref) || !map[page.ref] || page.blank || !page.edits || Array.isArray(page.edits) || typeof page.edits!=='object')throw Error('unmapped old page');
        for(const [k,v]of Object.entries(page.edits))if(!/^\d+$/.test(k)||Number(k)>=map[page.ref].wordCount||typeof v!=='string'||v.length>4000)throw Error('unknown old value');
      }
      const seeds=Array.from(document.getElementById('seed').content.querySelectorAll('section.page'));
      render(old.pages.map(page=>({src:`assets/source/p${page.ref+1}.jpg`,html:seeds[page.ref].innerHTML})));
      old.pages.forEach((page,pi)=>{
        const used=new Set();
        for(const [idx,expected,offsets]of map[page.ref].groups) {
          const field=fieldsCache.find(f=>f.page===pi+1&&f.index===idx);
          if(!field || hash(plain(field.node))!==expected)continue;
          let text=plain(field.node), changed=0;
          for(const [wi,start,end]of offsets.slice().reverse()) {
            if(!Object.prototype.hasOwnProperty.call(page.edits,wi))continue;
            used.add(String(wi));const value=page.edits[wi];
            if(value!==text.slice(start,end)){text=text.slice(0,start)+value+text.slice(end);changed++;}
          }
          if(changed){setText(field.node,text);imported+=changed;}
        }
        skipped+=Object.keys(page.edits).filter(k=>!used.has(k)).length;
      });
      clearVisual();
    } catch (_) {skipped++;}
    try{localStorage.setItem(MIGRATED,'1');}catch(_){}
    return `旧草稿已安全匹配 ${imported} 项；${skipped} 项/数据段无法确认（含旧空白页），旧版原始数据仍完整保留，未按序号强行覆盖。`;
  }
  async function pdfPages() {
    finish(false); persist(); await document.fonts.ready;
    // Freeze all pages before the asynchronous background captures.
    const snapshots = Array.from(pagesEl.querySelectorAll('.page')).map(sec => {
      const rect=sec.getBoundingClientRect(), k=W/rect.width, texts=[];
      sec.querySelectorAll('.t').forEach(n => {
        const walker=document.createTreeWalker(n,NodeFilter.SHOW_TEXT);
        while(walker.nextNode()) {
          const leaf=walker.currentNode, cs=getComputedStyle(leaf.parentElement), size=parseFloat(cs.fontSize);
          const ctx=document.createElement('canvas').getContext('2d');ctx.font=`${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          const metrics=ctx.measureText('Hg');
          const ascent=metrics.fontBoundingBoxAscent ?? size*.928, descent=metrics.fontBoundingBoxDescent ?? size*.244;
          let offset=0;
          for(const line of leaf.nodeValue.split('\n')) {
            if(line.length) {
              const range=document.createRange();range.setStart(leaf,offset);range.setEnd(leaf,offset+line.length);
              const r=range.getBoundingClientRect(), y=(r.top-rect.top)*k;
              texts.push({text:line,x:(r.left-rect.left)*k,y,size,bold:Number(cs.fontWeight)>=600,color:cs.color,
                baseline:y+(r.height*k-ascent-descent)/2+ascent,font:cs.fontFamily.startsWith('Arial') ? 'Arimo' : 'NatWest-RW'});
            }
            offset+=line.length+1;
          }
        }
      });
      const html=cleanHTML(sec.innerHTML); return {html,texts};
    });
    const result=[];
    for(const shot of snapshots) {
      const holder=document.createElement('div');
      holder.style.cssText=`position:absolute;left:-20000px;top:0;width:${W}px;height:${H}px;background:#fff;overflow:hidden;font-family:RW,Arial,sans-serif`;
      holder.innerHTML=shot.html;holder.querySelectorAll('.t').forEach(n=>n.remove());document.body.appendChild(holder);
      try {
        const canvas=await html2canvas(holder,{scale:1,backgroundColor:'#fff',useCORS:true,logging:false,width:W,height:H,windowWidth:W,windowHeight:H,scrollX:0,scrollY:0});
        result.push({width:W,height:H,background:canvas,texts:shot.texts});
      } finally {holder.remove();}
    }
    return result;
  }
  // One atomic, text-only VIP batch. Undo restores trusted local markup, not client HTML.
  let lastBatch = null;
  function batchUpdate(changes, operation) {
    finish(false); refresh();
    if (!Array.isArray(changes) || !changes.length) throw Error('没有选中的修改');
    const seen = new Set(), targets = changes.map(r => {
      const f=fieldsCache[r.idx];
      if (!f || seen.has(r.idx) || plain(f.node)!==r.before) throw Error('字段已变化，请重新生成预览');
      seen.add(r.idx);return {node:f.node,html:f.node.innerHTML,...r};
    });
    if(operation==='undo' && (!lastBatch || lastBatch.length!==targets.length || targets.some((r,i)=>lastBatch[i].node!==r.node || lastBatch[i].before!==r.after || lastBatch[i].after!==r.before))) throw Error('上次批量操作已失效，请重新检查文档');
    const previousBatch=lastBatch;
    try {
      targets.forEach((r,i)=>{if(operation==='undo')r.node.innerHTML=lastBatch[i].html;else setText(r.node,r.after);});
      if(targets.some(r=>plain(r.node)!==r.after))throw Error('修改结果校验不一致，已回退');
      const expected=JSON.stringify(state());persist();
      if(localStorage.getItem(KEY)!==expected)throw Error('原生草稿保存失败（可能存储已满），本次批量已回退');
      lastBatch=operation==='undo'?null:targets;notify();return true;
    } catch(e){targets.forEach(r=>r.node.innerHTML=r.html);lastBatch=previousBatch;persist();notify();throw e;}
  }
  window.ZDXT_TEMPLATE_ADAPTER={
    batchUpdate,
    canvasWidth:W,
    fields() {refresh();return fieldsCache.map(f=>({idx:f.id,page:f.page,label:`第${f.page}页 · ${plain(f.node).replace(/\n/g,' ').slice(0,36)||'空白字段'}`,value:plain(f.node),multiline:true}));},
    update(id,value) {const f=fieldsCache[Number(id)];if(!f)return false;setText(f.node,value);persist();emit(f.node);return true;},
    focus:focusField, save:persist, reset:resetDraft, preparePrint:persist, pdfPages
  };
  window.ZDXT_ULSTER_BOOT=function() {
    if(booted)return; booted=true;
    let list=null, notice='';
    const raw=localStorage.getItem(KEY);
    if(raw) {
      try {const s=JSON.parse(raw);if(s.v!==VER)throw new Error('unsupported');list=cleanPages(s.pages);}
      catch(_) {
        try {localStorage.setItem(KEY+'.backup-invalid-'+Date.now(),raw);}catch(_){booted=false;document.getElementById('status').textContent='草稿异常且无法备份：请先备份浏览器数据，再恢复模板';return;}
        notice='原草稿格式异常，已原样备份，当前展示最新母版。';
      }
    }
    if(!list)list=Array.from(document.getElementById('seed').content.querySelectorAll('section.page')).map((s,i)=>({src:`assets/source/p${i+1}.jpg`,html:s.innerHTML}));
    render(list); clearVisual();
    if(!raw)notice=migrateLegacy();
    pendingNotice=notice; persist();
  };
  window.dispatchEvent(new Event('ZDXT_ULSTER_READY'));
})();
