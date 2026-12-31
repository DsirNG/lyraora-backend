/* DBS six-page native model adapter. No competing draft, pricing or finance logic. */
(function () {
  'use strict';
  const app = window.statementApp;
  if (!app) return;
  let keys = [], lastBatch = null, highlighted = null, highlightTimer;
  const node = key => document.querySelector('.paper .t[data-key="' + key + '"]');
  function fields() {
    if (!keys.length) keys = app.data.pages.flatMap(p => p.elements.flatMap((e, i) => e.type === 'text' ? [`p${p.number}-e${i}`] : []));
    return keys.filter(k => node(k)).map(key => ({idx: keys.indexOf(key), page: Number(key.match(/^p(\d+)/)[1]), label: `第${key.match(/^p(\d+)/)[1]}页 · ${node(key).textContent.slice(0,42) || '空白字段'}`, value: node(key).textContent, multiline: false, editable: true}));
  }
  function update(idx, value) {
    if (!Number.isInteger(idx) || !keys[idx] || typeof value !== 'string') throw Error('无效字段');
    return app.updateText(keys[idx], value);
  }
  function saveDraft() {
    app.saveDraft();
    const saved = JSON.parse(localStorage.getItem(app.storageKey) || 'null');
    if (!saved || JSON.stringify(saved.fields) !== JSON.stringify(app.getEdits())) throw Error('原生草稿未保存，请检查浏览器存储');
  }
  function batchUpdate(changes, operation) {
    app.saveDraft();
    const current = new Map(fields().map(f => [f.idx,f.value])), seen = new Set();
    if (!Array.isArray(changes) || !changes.length) throw Error('空批量操作');
    for (const c of changes) {
      if (seen.has(c.idx) || !current.has(c.idx) || current.get(c.idx) !== c.before || typeof c.after !== 'string' || /[\r\n\t]/.test(c.after)) throw Error('字段已变化或不是单行文本，请重新生成预览');
      seen.add(c.idx);
    }
    if (operation === 'undo' && (!lastBatch || JSON.stringify(changes.map(c=>[c.idx,c.before,c.after])) !== JSON.stringify(lastBatch.map(c=>[c.idx,c.after,c.before])))) throw Error('上次批量操作已失效');
    try {
      for (const c of changes) if (update(c.idx,c.after) !== c.after) throw Error('文字被规范化，请重新生成预览');
      saveDraft();
    } catch (e) {
      for (const c of changes) update(c.idx,c.before);
      try { saveDraft(); } catch (_) {}
      throw e;
    }
    lastBatch = operation === 'undo' ? null : changes.map(c=>({...c}));
    return true;
  }
  window.ZDXT_TEMPLATE_ADAPTER = {
    fields, update, save: saveDraft, batchUpdate, canvasWidth: 1650,
    reset: () => app.resetAll(),
    // Left-panel onfocus means locate, not transfer keyboard focus into the iframe.
    focus: idx => {
      const el=node(keys[idx]);
      if (!el) return;
      clearTimeout(highlightTimer);
      if (highlighted) highlighted.classList.remove('zdxt-field-flash');
      highlighted=el;
      el.scrollIntoView({block:'center',behavior:'smooth'});
      el.classList.add('zdxt-field-flash');
      highlightTimer=setTimeout(() => { el.classList.remove('zdxt-field-flash'); highlighted=null; },900);
    },
    preparePrint: () => app.saveDraft()
  };
  window.addEventListener('ZDXT_DBS_EDIT', ev => {
    const idx=keys.indexOf(ev.detail.key);
    if(idx>=0)window.dispatchEvent(new CustomEvent('ZDXT_NATIVE_FIELD_EDITED',{detail:{idx,value:ev.detail.value}}));
  });
  app.ready.then(() => {fields();window.dispatchEvent(new Event('ZDXT_TEMPLATE_CHANGED'));});
  document.getElementById('btn-reset-confirm').addEventListener('click', () => {
    lastBatch=null; window.dispatchEvent(new Event('ZDXT_TEMPLATE_CHANGED'));
  });
})();
