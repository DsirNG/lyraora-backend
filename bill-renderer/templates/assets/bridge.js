/* =====================================================================
 * 星悦账单智排工坊 · 模板桥接脚本（新项目统一版）
 * ---------------------------------------------------------------------
 * 只做四件事：
 *   1. 水印（lyraora）：页面预览水印 + 打印水印
 *   2. 可编辑字段收集 / 回写 / 反向同步 / 重置
 *   3. 本地 PDF 导出（纯前端生成，支持 无水印 / 带水印）
 *   4. 与父页面（外壳）的消息协议
 * 不再包含：登录、充值、VIP、批量、扣币、旧服务端接口
 * ===================================================================== */
(function () {
  'use strict';

  var CFG = window.ZDXT_CFG || {};
  var SLUG = CFG.slug || 'template';
  var WM_TEXT = 'lyraora';
  var TARGET = (window.location.protocol === 'file:') ? '*' : window.location.origin;

  /* 每个模板的纸张选择器由构建期探测写入 CFG.paperSel */
  var PAPER_SEL = CFG.paperSel || '.sheet, .page, .a4-page, .statement-page, .paper';
  var RICH_BLOCK_SEL = 'table,div,p,ul,ol,li,section,article,h1,h2,h3,h4,h5,h6,blockquote,pre';
  var CHROME_SEL = CFG.chrome || '.toolbar, .top-toolbar, #toolbar, header.top, header.toolbar, header.top-toolbar, header.bar, header[aria-label], .pageBar, .pbar, .hint, .tip, nav';

  function post(msg) {
    try {
      if (window.parent && window.parent !== window) window.parent.postMessage(msg, TARGET);
    } catch (_) {}
  }
  function notify(done, message) {
    post({ type: 'ZDXT_LOCAL_PDF_STATUS', done: !!done, message: message || '' });
  }

  /* 少数模板（uk-ulster / uk-natwest / sg-dbs）的字段由模板自带的适配器提供 */
  var ADAPTER = null;
  function adapter() {
    if (!ADAPTER && CFG.native && window.ZDXT_TEMPLATE_ADAPTER) ADAPTER = window.ZDXT_TEMPLATE_ADAPTER;
    return ADAPTER;
  }

  /* ------------------------------------------------------------------ *
   * 1. 样式注入
   * ------------------------------------------------------------------ */
  function injectStyle() {
    var hide = CFG.hide || [];
    var css = [
      '.zdxt-wm-overlay{position:fixed;inset:0;z-index:2147483000;pointer-events:none!important;user-select:none!important;background-repeat:repeat}',
      '.zdxt-sheet-wm{position:absolute;inset:0;z-index:9999;pointer-events:none!important;user-select:none!important;background-repeat:repeat}',
      '.zdxt-field-flash{outline:2px solid #2563eb!important;background-color:rgba(37,99,235,.08)!important;transition:background-color .35s ease}',
      '#zdxtPrintWm{display:none}',
      'body.xy-exporting [contenteditable]{outline:none!important;box-shadow:none!important;caret-color:transparent!important}',
      'body.xy-exporting #zdxtGlobalWm,body.xy-exporting .zdxt-sheet-wm,body.xy-exporting #zdxtPrintWm{display:none!important}',
      'body.xy-exporting #compareOverlay{display:none!important}',
      '@media print{#zdxtPrintWm{display:block!important;position:fixed;inset:0;z-index:2147483000;pointer-events:none;overflow:hidden}#zdxtPrintWm span{display:block;font-family:sans-serif;font-size:15px;font-weight:800;color:rgba(15,23,42,.16);transform:rotate(-24deg);white-space:nowrap;line-height:4.2}}'
    ].concat(hide.map(function (sel) { return sel + '{display:none!important}'; }));
    var st = document.createElement('style');
    st.id = 'xy-bridge-style';
    st.textContent = css.join('\n');
    (document.head || document.documentElement).appendChild(st);
  }

  /* ------------------------------------------------------------------ *
   * 2. 纸张元素
   * ------------------------------------------------------------------ */
  function pageEls() {
    var els = Array.prototype.slice.call(document.querySelectorAll(PAPER_SEL));
    els = els.filter(function (el) {
      var r = el.getBoundingClientRect();
      return r.width >= 300 && r.height >= 300;
    });
    // 只保留最外层，避免 .sheet 包 .page 时重复导出
    return els.filter(function (el) {
      return !els.some(function (o) { return o !== el && o.contains(el); });
    });
  }

  /* ------------------------------------------------------------------ *
   * 3. 水印（lyraora）
   * ------------------------------------------------------------------ */
  function makeWatermarkDataUri() {
    var t = WM_TEXT.replace(/[<>&"']/g, '');
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="350" height="220"><g transform="rotate(-24 175 110)">' +
      '<text x="16" y="96" font-family="sans-serif" font-size="16" font-weight="800" fill="#0f172a" fill-opacity="0.14">' + t + '</text>' +
      '<text x="28" y="122" font-family="sans-serif" font-size="12.5" font-weight="700" fill="#0f172a" fill-opacity="0.10">' + t + '</text>' +
      '</g></svg>';
    return 'url("data:image/svg+xml;utf8,' + encodeURIComponent(svg) + '")';
  }
  var wmBg = makeWatermarkDataUri();

  function applyWatermarks() {
    if (!document.body) return;
    if (!document.getElementById('zdxtGlobalWm')) {
      var ov = document.createElement('div');
      ov.id = 'zdxtGlobalWm';
      ov.className = 'zdxt-wm-overlay';
      ov.style.backgroundImage = wmBg;
      document.body.appendChild(ov);
    }
    if (!document.getElementById('zdxtPrintWm')) {
      var pw = document.createElement('div');
      pw.id = 'zdxtPrintWm';
      pw.className = 'zdxt-wm-overlay';
      var spans = '';
      for (var i = 0; i < 14; i++) spans += '<span>' + WM_TEXT + ' · ' + WM_TEXT + '</span>';
      pw.innerHTML = spans;
      document.body.appendChild(pw);
    }
    pageEls().forEach(function (sheet) {
      if (sheet.querySelector('.zdxt-sheet-wm')) return;
      var cs = window.getComputedStyle(sheet);
      if (cs.position === 'static') sheet.style.position = 'relative';
      var swm = document.createElement('div');
      swm.className = 'zdxt-sheet-wm';
      swm.style.backgroundImage = wmBg;
      sheet.appendChild(swm);
    });
  }

  var wmObserver = new MutationObserver(function () { applyWatermarks(); });

  /* ------------------------------------------------------------------ *
   * 4. 可编辑字段
   * ------------------------------------------------------------------ */
  var editableNodes = [];
  var formDraftRestored = false;
  var formDraftTimer = null;
  var resetting = false;

  function draftNodeIsRich(el) { return !!(el && el.children && el.children.length > 0); }
  function draftSerializeNode(el) {
    if (!draftNodeIsRich(el)) return { t: el.textContent };
    var c = el.cloneNode(true);
    c.querySelectorAll('.zdxt-sheet-wm, #zdxtGlobalWm, #zdxtPrintWm, script, style, iframe, link').forEach(function (n) { n.remove(); });
    return { h: c.innerHTML };
  }
  function draftSanitize(html) {
    var d = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
    d.querySelectorAll('script, style, iframe, link, object, embed').forEach(function (n) { n.remove(); });
    d.querySelectorAll('*').forEach(function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (a) {
        if (/^on/i.test(a.name) || ((a.name === 'href' || a.name === 'src') && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
      });
    });
    return d.body.innerHTML;
  }
  function purgeLegacyFormDrafts() {
    try {
      Object.keys(localStorage).filter(function (k) { return /^zdxt_form_.+_v1$/.test(k); }).forEach(function (k) { localStorage.removeItem(k); });
    } catch (_) {}
  }
  function saveFormDraft() {
    if (resetting) return;   // 重置进行中：pagehide 不得把废弃的编辑写回草稿
    var ad = adapter();
    if (ad) { if (ad.save) { try { ad.save(); } catch (_) {} } return; }
    if (!CFG.formDraftKey || !editableNodes.length) return;
    try {
      localStorage.setItem(CFG.formDraftKey, JSON.stringify(editableNodes.map(draftSerializeNode)));
    } catch (_) {}
  }
  function scheduleDraftSave() {
    if (resetting || !CFG.formDraftKey) return;
    clearTimeout(formDraftTimer);
    formDraftTimer = setTimeout(saveFormDraft, 200);
  }

  function inferFieldLabel(el, idx) {
    var text = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    var cls = ((el.className || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('data-field') || '')).toLowerCase();
    if (/name|holder|customer|owner|recipient/.test(cls)) return '账户持有人 / 姓名';
    if (/addr|street|postcode|city/.test(cls)) return '账单地址';
    if (/iban/.test(cls)) return 'IBAN 国际账号';
    if (/bic|swift/.test(cls)) return 'BIC / SWIFT 代码';
    if (/sort/.test(cls)) return 'Sort Code 银行代码';
    if (/period|date|month|issue/.test(cls)) return '日期 / 账单周期';
    if (/acc|profile|meter|ref/.test(cls)) return '账号 / 编号';
    if (/bal|total|amount|sum/.test(cls)) return '金额 / 余额';
    var prev = el.previousElementSibling;
    if (prev) {
      var pt = (prev.innerText || '').trim().replace(/\s+/g, ' ');
      if (pt.length >= 2 && pt.length <= 26) return pt;
    }
    if (text.length > 0 && text.length <= 18) return '字段 #' + (idx + 1) + ' (' + text.slice(0, 10) + ')';
    return '可编辑区域 #' + (idx + 1);
  }

  function isVisible(el) {
    if (el.closest('#zdxtGlobalWm, #zdxtPrintWm')) return false;
    if (el.closest(CHROME_SEL)) return false;
    if (!el.getClientRects().length) return false;
    var cs = window.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  function collectEditableFields() {
    var ad = adapter();
    if (ad) {
      var nf = [];
      try { nf = ad.fields() || []; } catch (_) { nf = []; }
      if (nf.length) {
        post({ type: 'ZDXT_FIELDS_READY', slug: SLUG, totalCount: nf.length, fields: nf, native: true });
      }
      return;
    }
    var nodes = Array.prototype.slice.call(document.querySelectorAll('[contenteditable="true"], [contenteditable=""]'));
    nodes = nodes.filter(function (el) {
      if (!isVisible(el)) return false;
      var txt = (el.innerText || '').trim();
      return txt.length > 0 || el.children.length === 0;
    });
    editableNodes = nodes;

    if (CFG.formDraftKey && !formDraftRestored) {
      formDraftRestored = true;
      purgeLegacyFormDrafts();
      try {
        var saved = JSON.parse(localStorage.getItem(CFG.formDraftKey) || 'null');
        if (Array.isArray(saved) && saved.length === nodes.length) {
          saved.forEach(function (entry, idx) {
            var el = nodes[idx];
            if (!entry || typeof entry !== 'object') return;
            if (typeof entry.h === 'string' && entry.h.length <= 200000) el.innerHTML = draftSanitize(entry.h);
            else if (typeof entry.t === 'string' && entry.t.length <= 100000) el.textContent = entry.t;
          });
        }
      } catch (_) {}
    }

    var fields = [];
    nodes.forEach(function (el, idx) {
      if (el.querySelector(RICH_BLOCK_SEL)) return;   // 版块级富文本容器只支持页面内直接改，避免左侧纯文本回写压平结构
      var value = (el.innerText || '').trim();
      fields.push({
        idx: idx,
        label: inferFieldLabel(el, idx),
        value: value,
        multiline: value.indexOf('\n') !== -1 || value.length > 36
      });
    });

    post({ type: 'ZDXT_FIELDS_READY', slug: SLUG, totalCount: nodes.length, fields: fields });
  }

  /* ------------------------------------------------------------------ *
   * 5. 重置
   * ------------------------------------------------------------------ */
  function resetContent() {
    resetting = true;
    clearTimeout(formDraftTimer);
    // sg-dbs：直接强制重置（resetAll(true) 不走确认弹窗），无需 reload
    if (SLUG === 'sg-dbs' && window.statementApp && window.statementApp.resetAll) {
      try { window.statementApp.resetAll(true); } catch (_) {}
      setTimeout(function () {
        resetting = false;
        collectEditableFields();
      }, 120);
      return;
    }
    var ad = adapter();
    if (ad && ad.reset) { try { ad.reset(); } catch (_) {} }
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      keys.forEach(function (k) {
        if (!k) return;
        if (CFG.storageKey && (k === CFG.storageKey || k.indexOf(CFG.storageKey) === 0)) { localStorage.removeItem(k); return; }
        if (CFG.formDraftKey && k === CFG.formDraftKey) { localStorage.removeItem(k); return; }
        if (k.indexOf(SLUG) !== -1) localStorage.removeItem(k);
      });
      purgeLegacyFormDrafts();
    } catch (_) {}
    location.reload();
  }

  /* ------------------------------------------------------------------ *
   * 6. 本地 PDF 导出（无水印 / 带水印）
   * ------------------------------------------------------------------ */
  function drawPdfWatermark(canvas, text) {
    var c = canvas.getContext('2d');
    var cw = canvas.width, ch = canvas.height;
    var label = String(text || WM_TEXT).replace(/[<>&"']/g, '');
    var fs = Math.max(26, Math.round(cw * 0.013));
    c.save();
    c.font = '800 ' + fs + 'px sans-serif';
    c.fillStyle = 'rgba(15, 23, 42, 0.14)';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.translate(cw / 2, ch / 2);
    c.rotate(-24 * Math.PI / 180);
    var stepX = Math.round(c.measureText(label).width + fs * 6);
    var stepY = Math.round(fs * 5.5);
    var diag = Math.ceil(Math.sqrt(cw * cw + ch * ch) / 2) + fs * 2;
    for (var y = -diag; y <= diag; y += stepY) {
      for (var x = -diag; x <= diag; x += stepX) c.fillText(label, x, y);
    }
    c.restore();
  }

  function toBlob(canvas, type, q) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) { b ? resolve(b) : reject(new Error('canvas 导出失败')); }, type, q);
    });
  }

  function saveBlob(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 8000);
  }

  function buildPdf(imgs) {
    var enc = new TextEncoder(), parts = [], offs = [];
    var len = 0;
    var push = function (d) { var b = (typeof d === 'string') ? enc.encode(d) : d; parts.push(b); len += b.length; };
    var n = imgs.length, pageObj = function (i) { return 3 + 3 * i; }, contObj = function (i) { return 4 + 3 * i; }, imgObj = function (i) { return 5 + 3 * i; };
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    var obj = function (num, body) { offs[num] = len; push(num + ' 0 obj\n' + body + '\nendobj\n'); };
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [' + imgs.map(function (_, i) { return pageObj(i) + ' 0 R'; }).join(' ') + '] /Count ' + n + ' >>');
    imgs.forEach(function (im, i) {
      var pw = 595.28, ph = Math.round(pw * im.h / im.w * 100) / 100;   // 按纸张实际比例出页，不拉伸
      obj(pageObj(i), '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pw + ' ' + ph + '] /Resources << /XObject << /Im' + i + ' ' + imgObj(i) + ' 0 R >> >> /Contents ' + contObj(i) + ' 0 R >>');
      var content = 'q ' + pw + ' 0 0 ' + ph + ' 0 0 cm /Im' + i + ' Do Q';
      obj(contObj(i), '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
      offs[imgObj(i)] = len;
      push(imgObj(i) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + im.w + ' /Height ' + im.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + im.bytes.length + ' >>\nstream\n');
      push(im.bytes);
      push('\nendstream\nendobj\n');
    });
    var total = 3 + 3 * n, xref = len;
    var x = 'xref\n0 ' + total + '\n0000000000 65535 f \n';
    for (var k = 1; k < total; k++) x += String(offs[k]).padStart(10, '0') + ' 00000 n \n';
    push(x);
    push('trailer\n<< /Size ' + total + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
    return new Blob(parts, { type: 'application/pdf' });
  }

  /* 截取单页：临时还原缩放/变换，保证输出像素尺寸与页面排版尺寸一致 */
  async function capturePage(el) {
    var w = el.offsetWidth, h = el.offsetHeight;
    if (!w || !h) throw new Error('页面尺寸异常');
    var scale = Math.min(3, Math.max(1, Math.round((2400 / w) * 10) / 10));

    var saved = [];
    var p = el.parentElement;
    while (p && p !== document.documentElement) {
      var cs = window.getComputedStyle(p);
      var tf = cs.transform && cs.transform !== 'none';
      var zm = cs.zoom && cs.zoom !== '1' && cs.zoom !== 'normal';
      var sc = cs.scale && cs.scale !== 'none' && cs.scale !== '1';
      if (tf || zm || sc) {
        saved.push([p, p.style.transform, p.style.zoom, p.style.scale]);
        if (tf) p.style.transform = 'none';
        if (zm) p.style.zoom = '1';
        if (sc) p.style.scale = 'none';
      }
      p = p.parentElement;
    }

    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });
      return await window.html2canvas(el, {
        scale: scale,
        backgroundColor: '#ffffff',
        useCORS: true,
        logging: false,
        width: w,
        height: h,
        windowWidth: Math.max(w + 60, window.innerWidth),
        windowHeight: Math.max(h + 60, window.innerHeight),
        scrollX: 0,
        scrollY: 0
      });
    } finally {
      saved.forEach(function (s) { s[0].style.transform = s[1]; s[0].style.zoom = s[2]; s[0].style.scale = s[3]; });
    }
  }

  var pdfBusy = false;
  async function exportLocalPdf(withWatermark) {
    if (pdfBusy) return;
    var els = pageEls();
    if (!els.length) { notify(true, '没有找到可导出的页面'); return; }
    if (typeof window.html2canvas !== 'function') { notify(true, '当前模板缺少 html2canvas，无法导出 PDF'); return; }

    pdfBusy = true;
    document.body.classList.add('xy-exporting');
    document.body.classList.add('exporting');
    notify(false, '正在生成 PDF（共 ' + els.length + ' 页）…');
    try {
      var imgs = [];
      for (var i = 0; i < els.length; i++) {
        notify(false, '正在生成 PDF：第 ' + (i + 1) + ' / ' + els.length + ' 页…');
        var c = await capturePage(els[i]);
        if (withWatermark) drawPdfWatermark(c, WM_TEXT);
        var blob = await toBlob(c, 'image/jpeg', 0.93);
        imgs.push({ bytes: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height });
      }
      var pdf = buildPdf(imgs);
      var name = (CFG.fileBase || SLUG) + '.pdf';
      saveBlob(pdf, name);
      notify(true, '已导出 PDF（' + els.length + ' 页 · ' + (withWatermark ? '带水印' : '无水印') + '）');
    } catch (err) {
      console.error('[xy] PDF 导出失败', err);
      notify(true, 'PDF 导出失败：' + ((err && err.message) ? err.message : err));
    } finally {
      document.body.classList.remove('xy-exporting');
      document.body.classList.remove('exporting');
      pdfBusy = false;
    }
  }

  /* ------------------------------------------------------------------ *
   * 7. 消息协议
   * ------------------------------------------------------------------ */
  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    if (window.location.protocol !== 'file:' && ev.origin !== window.location.origin) return;
    var msg = ev.data || {};
    if (msg.type === 'ZDXT_PING') {
      post({ type: 'ZDXT_PONG', slug: SLUG });
    } else if (msg.type === 'ZDXT_UPDATE_FIELD') {
      var ad = adapter();
      if (ad) { try { ad.update(msg.idx, msg.value); } catch (_) {} return; }
      var target = editableNodes[msg.idx];
      if (!target) return;
      target.classList.add('zdxt-field-flash');
      setTimeout(function () { target.classList.remove('zdxt-field-flash'); }, 450);
      var richBlock = !!target.querySelector(RICH_BLOCK_SEL);
      if (!richBlock && typeof msg.value === 'string' && target.innerText !== msg.value) {
        target.innerText = msg.value;
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('keyup', { bubbles: true }));
      }
      scheduleDraftSave();
    } else if (msg.type === 'ZDXT_FOCUS_FIELD') {
      var ad2 = adapter();
      if (ad2) { try { ad2.focus(msg.idx); } catch (_) {} return; }
      var t2 = editableNodes[msg.idx];
      if (t2) {
        t2.scrollIntoView({ behavior: 'smooth', block: 'center' });
        t2.classList.add('zdxt-field-flash');
        setTimeout(function () { t2.classList.remove('zdxt-field-flash'); }, 900);
      }
    } else if (msg.type === 'ZDXT_SAVE_DRAFT') {
      saveFormDraft();
    } else if (msg.type === 'ZDXT_RESET_TEMPLATE') {
      resetContent();
    } else if (msg.type === 'ZDXT_REFRESH_FIELDS') {
      collectEditableFields();
    } else if (msg.type === 'ZDXT_LOCAL_PDF') {
      exportLocalPdf(!!msg.watermark);
    }
  });

  /* 画布内直接编辑 → 反向同步到左侧面板 */
  document.addEventListener('input', function (e) {
    scheduleDraftSave();
    var idx = editableNodes.indexOf(e.target);
    if (idx !== -1) {
      post({ type: 'ZDXT_CANVAS_EDITED', idx: idx, value: e.target.innerText });
    }
  }, true);

  /* 原生适配器模板：画布内编辑事件 → 同步左侧面板 */
  window.addEventListener('ZDXT_NATIVE_FIELD_EDITED', function (ev) {
    var d = ev.detail;
    if (d) post({ type: 'ZDXT_CANVAS_EDITED', idx: d.idx, value: d.value });
  });

  window.addEventListener('pagehide', saveFormDraft);
  window.addEventListener('beforeprint', function () { saveFormDraft(); applyWatermarks(); });

  /* 模板增删页 / 复制 / 重置后：重补水印、重新收集字段 */
  var changeTimer = null;
  window.addEventListener('ZDXT_TEMPLATE_CHANGED', function () {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(function () {
      applyWatermarks();
      collectEditableFields();
    }, 80);
  });

  /* 导出前清理：页面内误触发的原生 alert 不会影响导出流程 */
  function boot() {
    injectStyle();
    applyWatermarks();
    wmObserver.observe(document.body, { childList: true, subtree: true });
    setTimeout(function () {
      applyWatermarks();
      collectEditableFields();
    }, 240);
    setTimeout(collectEditableFields, 900);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
