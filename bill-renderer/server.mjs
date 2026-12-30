/* =====================================================================
 * 账单智排工坊 · 内部渲染服务
 * ---------------------------------------------------------------------
 * 仅接受携带 x-bill-renderer-token 的内部请求（由 core Worker 转发）。
 * 静态伺服 templates/，同源宿主页加载模板 iframe，产出水印 PNG / 无水印
 * PNG / PDF。模板 HTML 不对外暴露。
 * ===================================================================== */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { BillRenderer } from "./render-core.mjs";

const ROOT = path.resolve(process.env.BILL_TEMPLATES_DIR || path.join(process.cwd(), "templates"));
const PORT = Number(process.env.PORT || 8099);
const TOKEN = process.env.BILL_RENDERER_TOKEN || "";
const MAX_BODY = 512 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".eot": "application/vnd.ms-fontobject",
};

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("BODY_TOO_LARGE"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (_) {
        reject(Object.assign(new Error("BAD_JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function harness(slug) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff">
<iframe id="f" src="/preview/${encodeURIComponent(slug)}/index.html" style="width:1700px;height:1200px;border:0"></iframe>
<script>
window.addEventListener('message', function(e){ if (window.__billRelay) window.__billRelay(e.data || {}); });
</script>
</body></html>`;
}

const renderer = await BillRenderer.create({ origin: "" }); // origin 在 listen 后回填

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const p = u.pathname;

  if (p === "/health" && req.method === "GET") {
    return json(res, 200, { ok: true, active: renderer.active });
  }
  if (TOKEN && req.headers["x-bill-renderer-token"] !== TOKEN) {
    return json(res, 401, { error: "Unauthorized" });
  }

  try {
    if (p === "/__harness" && req.method === "GET") {
      const slug = String(u.searchParams.get("slug") || "de-revolut").replace(/[^a-z0-9-]/gi, "");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(harness(slug));
    }
    if (p === "/fields" && req.method === "POST") {
      const body = await readBody(req);
      const slug = String(body.slug || "");
      return json(res, 200, await renderer.fields(slug));
    }
    if (p === "/render" && req.method === "POST") {
      const body = await readBody(req);
      const slug = String(body.slug || "");
      const result = await renderer.render(slug, {
        fields: body.fields,
        watermark: !!body.watermark,
        format: body.format,
      });
      return json(res, 200, result);
    }
    // 静态资源（仅同源宿主页 iframe 使用；外部入口需 token 且只放行 slug 目录）
    if (req.method === "GET" || req.method === "HEAD") {
      const fp = path.resolve(ROOT, "." + decodeURIComponent(p));
      if (!fp.startsWith(ROOT + path.sep) && fp !== ROOT) return json(res, 403, { error: "Forbidden" });
      if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) return json(res, 404, { error: "Not Found" });
      res.writeHead(200, { "content-type": MIME[path.extname(fp).toLowerCase()] || "application/octet-stream" });
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(fp).pipe(res);
    }
    return json(res, 404, { error: "Not Found" });
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (status >= 500) console.error("[bill-renderer] failed", p, err);
    return json(res, status, { error: err && err.message ? err.message : "Internal Error" });
  }
});

await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
renderer.origin = `http://127.0.0.1:${PORT}`;
console.log(`[bill-renderer] listening on ${renderer.origin}, templates=${ROOT}, token=${TOKEN ? "set" : "off"}`);

const shutdown = async () => {
  server.close();
  await renderer.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
