/* =====================================================================
 * 账单智排工坊 · 服务端 Chromium 渲染内核
 * ---------------------------------------------------------------------
 * 在隔离的宿主页中用 iframe 加载模板，复用模板自带的 html2canvas 与
 * ZDXT_CFG，服务端统一完成：字段回填、带水印 PNG 预览、无水印 PNG/PDF
 * 导出。模板原始 DOM 不出服务端，前端只拿到渲染后的位图。
 * ===================================================================== */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const fs = require("node:fs");

const PLAYWRIGHT_CANDIDATES = [
  () => require("playwright-core"),
  () =>
    createRequire(
      "D:/blog/deepseek-harness/node_modules/.pnpm/playwright-core@1.61.1/node_modules/playwright-core/package.json",
    )("playwright-core"),
];

let playwright = null;
function loadPlaywright() {
  if (playwright) return playwright;
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      playwright = candidate();
      return playwright;
    } catch (_) {}
  }
  throw new Error("playwright-core is not installed");
}

const CHROME_CANDIDATES = [
  process.env.BILL_CHROME_PATH,
  "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe",
  "C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1223/chrome-win64/chrome.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch (_) {}
  }
  return undefined; // 交给 playwright 自带浏览器解析
}

/** 在 iframe 页面上下文中执行：回填字段 + 截取每页 + 可选水印 + 输出 PNG/PDF base64。 */
async function renderInFrame(frame, options) {
  const { fields = [], watermark = false, format = "png", scaleCap = 2.2 } = options;
  return await frame.evaluate(
    async ({ fields, watermark, format, scaleCap }) => {
      const CFG = window.ZDXT_CFG || {};
      const WM_TEXT = "lyraora";
      const PAPER_SEL = CFG.paperSel || ".sheet, .page, .a4-page, .statement-page, .paper";

      function pageEls() {
        let els = Array.prototype.slice.call(document.querySelectorAll(PAPER_SEL));
        els = els.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 300 && r.height >= 300;
        });
        return els.filter((el) => !els.some((o) => o !== el && o.contains(el)));
      }

      function drawWatermark(canvas) {
        const c = canvas.getContext("2d");
        const cw = canvas.width;
        const ch = canvas.height;
        const label = WM_TEXT;
        const fs = Math.max(26, Math.round(cw * 0.013));
        c.save();
        c.font = "800 " + fs + "px sans-serif";
        c.fillStyle = "rgba(15, 23, 42, 0.14)";
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.translate(cw / 2, ch / 2);
        c.rotate((-24 * Math.PI) / 180);
        const stepX = Math.round(c.measureText(label).width + fs * 6);
        const stepY = Math.round(fs * 5.5);
        const diag = Math.ceil(Math.sqrt(cw * cw + ch * ch) / 2) + fs * 2;
        for (let y = -diag; y <= diag; y += stepY) {
          for (let x = -diag; x <= diag; x += stepX) c.fillText(label, x, y);
        }
        c.restore();
      }

      async function capturePage(el) {
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        if (!w || !h) throw new Error("页面尺寸异常");
        const scale = Math.min(scaleCap, Math.max(1, Math.round((2200 / w) * 10) / 10));
        const saved = [];
        let p = el.parentElement;
        while (p && p !== document.documentElement) {
          const cs = window.getComputedStyle(p);
          const tf = cs.transform && cs.transform !== "none";
          const zm = cs.zoom && cs.zoom !== "1" && cs.zoom !== "normal";
          const sc = cs.scale && cs.scale !== "none" && cs.scale !== "1";
          if (tf || zm || sc) {
            saved.push([p, p.style.transform, p.style.zoom, p.style.scale]);
            if (tf) p.style.transform = "none";
            if (zm) p.style.zoom = "1";
            if (sc) p.style.scale = "none";
          }
          p = p.parentElement;
        }
        try {
          if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
          if (document.fonts && document.fonts.ready) await document.fonts.ready;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return await window.html2canvas(el, {
            scale,
            backgroundColor: "#ffffff",
            useCORS: true,
            logging: false,
            width: w,
            height: h,
            windowWidth: Math.max(w + 60, window.innerWidth),
            windowHeight: Math.max(h + 60, window.innerHeight),
            scrollX: 0,
            scrollY: 0,
          });
        } finally {
          saved.forEach((s) => {
            s[0].style.transform = s[1];
            s[0].style.zoom = s[2];
            s[0].style.scale = s[3];
          });
        }
      }

      function toBase64(canvas, type, q) {
        const data = canvas.toDataURL(type, q);
        return data.slice(data.indexOf(",") + 1);
      }

      // 字段由宿主页以父窗口身份注入（bridge 校验 ev.source === window.parent）
      document.body.classList.add("xy-exporting", "exporting");

      // 逐页截图
      const els = pageEls();
      if (!els.length) throw new Error("NO_PAPER_ELEMENTS");
      if (typeof window.html2canvas !== "function") throw new Error("NO_HTML2CANVAS");
      const pngs = [];
      for (const el of els) {
        const canvas = await capturePage(el);
        if (watermark) drawWatermark(canvas);
        pngs.push({ b64: toBase64(canvas, "image/png"), w: canvas.width, h: canvas.height, canvas });
      }

      // PDF：返回每页 JPEG 的 base64 与尺寸，由 Node 侧用 Buffer 组装（规避 btoa 二进制编码问题）
      const jpegs = pngs.map((p) => {
        const data = p.canvas.toDataURL("image/jpeg", 0.93);
        return { b64: data.slice(data.indexOf(",") + 1), w: p.w, h: p.h };
      });

      let out = "";
      let mime = "image/png";
      if (format === "pdf") {
        mime = "application/pdf";
        return { jpegs, mime, pages: els.length, format: "pdf" };
      }
      // PNG：单页直接返回；多页纵向拼接为长图，便于预览与下载
      if (pngs.length === 1) {
        out = pngs[0].b64;
      } else {
        const totalH = pngs.reduce((acc, p) => acc + p.h, 0);
        const maxW = Math.max(...pngs.map((p) => p.w));
        const merged = document.createElement("canvas");
        merged.width = maxW;
        merged.height = totalH;
        const mc = merged.getContext("2d");
        mc.fillStyle = "#ffffff";
        mc.fillRect(0, 0, maxW, totalH);
        let y = 0;
        for (const p of pngs) {
          const img = new Image();
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = "data:image/png;base64," + p.b64;
          });
          mc.drawImage(img, 0, y);
          y += p.h;
        }
        out = toBase64(merged, "image/png");
      }
      return { base64: out, mime, pages: els.length, width: pngs[0].w, height: pngs.reduce((a, p) => a + p.h, 0) };
    },
    { fields, watermark, format, scaleCap },
  );
}

/** 用 Buffer 拼装 JPEG 图片流 PDF，保证字节级准确。 */
function buildPdfFromJpegs(jpegs) {
  const parts = [];
  const offs = [];
  let len = 0;
  const push = (d) => {
    const b = typeof d === "string" ? Buffer.from(d, "binary") : d;
    parts.push(b);
    len += b.length;
  };
  const n = jpegs.length;
  const pageObj = (i) => 3 + 3 * i;
  const contObj = (i) => 4 + 3 * i;
  const imgObj = (i) => 5 + 3 * i;
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const obj = (num, body) => {
    offs[num] = len;
    push(num + " 0 obj\n" + body + "\nendobj\n");
  };
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [" + jpegs.map((_, i) => pageObj(i) + " 0 R").join(" ") + "] /Count " + n + " >>");
  jpegs.forEach((im, i) => {
    const bytes = Buffer.from(im.b64, "base64");
    const pw = 595.28;
    const ph = Math.round(((pw * im.h) / im.w) * 100) / 100;
    obj(pageObj(i), "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + pw + " " + ph + "] /Resources << /XObject << /Im" + i + " " + imgObj(i) + " 0 R >> >> /Contents " + contObj(i) + " 0 R >>");
    const content = "q " + pw + " 0 0 " + ph + " 0 0 cm /Im" + i + " Do Q";
    obj(contObj(i), "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream");
    offs[imgObj(i)] = len;
    push(imgObj(i) + " 0 obj\n<< /Type /XObject /Subtype /Image /Width " + im.w + " /Height " + im.h + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + bytes.length + " >>\nstream\n");
    push(bytes);
    push("\nendstream\nendobj\n");
  });
  const total = 3 + 3 * n;
  const xref = len;
  let x = "xref\n0 " + total + "\n0000000000 65535 f \n";
  for (let k = 1; k < total; k++) x += String(offs[k]).padStart(10, "0") + " 00000 n \n";
  push(x);
  push("trailer\n<< /Size " + total + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
  return Buffer.concat(parts).toString("base64");
}

export class BillRenderer {
  constructor({ origin, browser }) {
    this.origin = origin;
    this.browser = browser;
    this.semaphore = 4;
    this.active = 0;
    this.queue = [];
  }

  static async create({ origin }) {
    const { chromium } = loadPlaywright();
    const browser = await chromium.launch({
      executablePath: findChrome(),
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--font-render-hinting=none"],
    });
    return new BillRenderer({ origin, browser });
  }

  async close() {
    await this.browser.close();
  }

  async withSlot(task) {
    if (this.active >= this.semaphore) {
      await new Promise((r) => this.queue.push(r));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  async run(slug, action) {
    if (!/^[a-z0-9-]+$/.test(slug)) throw Object.assign(new Error("INVALID_SLUG"), { status: 400 });
    return await this.withSlot(async () => {
      const context = await this.browser.newContext({
        viewport: { width: 1800, height: 1400 },
        deviceScaleFactor: 1,
        acceptDownloads: false,
      });
      const page = await context.newPage();
      const messages = [];
      await page.exposeFunction("__billRelay", (m) => messages.push(m));
      try {
        await page.goto(`${this.origin}/__harness?slug=${encodeURIComponent(slug)}`, {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        await page.waitForFunction(() => {
          const f = document.getElementById("f");
          return f && f.contentDocument && f.contentDocument.readyState !== "loading";
        }, null, { timeout: 30000 });
        // 等待 bridge 发出字段清单
        let ready = null;
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          ready = messages.find((m) => m && m.type === "ZDXT_FIELDS_READY" && m.slug === slug);
          if (ready) break;
          await page.waitForTimeout(100);
        }
        if (!ready) throw Object.assign(new Error("TEMPLATE_FIELDS_TIMEOUT"), { status: 504 });
        const iframe = page.frames().find((fr) => fr.url().includes(`/preview/${slug}/index.html`));
        if (!iframe) throw Object.assign(new Error("TEMPLATE_FRAME_MISSING"), { status: 500 });
        const applyFields = async (fields) => {
          await page.evaluate((list) => {
            const f = document.getElementById("f");
            const origin = new URL(f.src).origin;
            for (const item of list) {
              if (typeof item.idx !== "number") continue;
              f.contentWindow.postMessage(
                { type: "ZDXT_UPDATE_FIELD", idx: item.idx, value: String(item.value ?? "") },
                origin,
              );
            }
          }, fields);
          await page.waitForTimeout(160);
        };
        return await action({ iframe, fields: ready.fields || [], totalCount: ready.totalCount || 0, applyFields });
      } finally {
        await context.close();
      }
    });
  }

  async fields(slug) {
    return await this.run(slug, async ({ fields, totalCount }) => ({
      slug,
      totalCount,
      fields: fields.map((f) => ({ idx: f.idx, label: f.label, value: f.value, multiline: !!f.multiline })),
    }));
  }

  async render(slug, options) {
    return await this.run(slug, async ({ iframe, fields, applyFields }) => {
      const incoming = Array.isArray(options.fields) ? options.fields : [];
      const byIdx = new Map(incoming.map((f) => [Number(f.idx), String(f.value ?? "")]));
      const changed = fields
        .filter((f) => byIdx.has(f.idx) && byIdx.get(f.idx) !== f.value)
        .map((f) => ({ idx: f.idx, value: byIdx.get(f.idx) }));
      if (changed.length) await applyFields(changed);
      const result = await renderInFrame(iframe, {
        watermark: !!options.watermark,
        format: options.format === "pdf" ? "pdf" : "png",
      });
      if (result.jpegs) {
        return { slug, base64: buildPdfFromJpegs(result.jpegs), mime: "application/pdf", pages: result.pages };
      }
      return { slug, ...result };
    });
  }
}
