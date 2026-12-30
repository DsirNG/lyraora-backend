import { apiError, jsonResponse, type D1Binding } from "@dinqor/worker-runtime";
import { BILL_STUDIO_SLUGS, BILL_STUDIO_TEMPLATES } from "../bill-studio-templates.js";
import { pointsExpiryStatements } from "../mappers/points-expiry.js";
import { readJsonObject } from "./http-input.js";

/** 免水印下载单价：5 积分 = 5000 毫积分；新用户首单免费。 */
const EXPORT_PRICE_MILLI = 5000;
const BIZ_TYPE = "bill-studio-download";
const MAX_FIELDS = 300;
const MAX_VALUE_CHARS = 100000;
const MAX_BODY = 1024 * 1024;

interface BillStudioEnvironment {
  DB: D1Binding;
  BILL_RENDERER_URL?: string;
  BILL_RENDERER_TOKEN?: string;
}

interface ChargeResult {
  charged: number;
  free: boolean;
  balance: number;
}

interface RendererUser {
  id: number;
  role: string;
}

type ResolveUser = (request: Request) => Promise<RendererUser | Response>;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function validSlug(value: unknown): value is string {
  return typeof value === "string" && BILL_STUDIO_SLUGS.has(value);
}

function validBizKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{8,128}$/.test(value);
}

function validFields(value: unknown): { idx: number; value: string }[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_FIELDS) return null;
  const result: { idx: number; value: string }[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const idx = (item as Record<string, unknown>).idx;
    const text = (item as Record<string, unknown>).value;
    if (!Number.isSafeInteger(idx) || (idx as number) < 0 || (idx as number) > 10000) return null;
    if (typeof text !== "string" || text.length > MAX_VALUE_CHARS) return null;
    result.push({ idx: idx as number, value: text });
  }
  return result;
}

async function rendererCall(
  env: BillStudioEnvironment,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const base = env.BILL_RENDERER_URL;
  if (!base) return apiError(503, "账单排版服务暂不可用");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.BILL_RENDERER_TOKEN) headers["x-bill-renderer-token"] = env.BILL_RENDERER_TOKEN;
  try {
    return await fetch(new URL(path, base), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    console.error("bill-studio.renderer-unreachable", {
      path,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return apiError(503, "账单排版服务暂不可用");
  }
}

/**
 * 幂等计费：新用户首单免费，之后每次 5000 毫积分。
 * 首单资格用 bill_studio_free 主键原子抢占；下载幂等用 bill_studio_download.biz_key；
 * 实际扣减写 points_ledger（amount > 0），由触发器维护余额与套餐批次。
 */
async function chargeExport(
  db: D1Binding,
  userId: number,
  bizKey: string,
  slug: string,
  format: string,
): Promise<ChargeResult | Response> {
  const existing = await db
    .prepare("SELECT charged FROM bill_studio_download WHERE biz_key=? AND user_id=?")
    .bind(bizKey, userId)
    .first<{ charged: number }>();
  if (existing) {
    const row = await db
      .prepare("SELECT balance FROM sys_user_points WHERE user_id=?")
      .bind(userId)
      .first<{ balance: number }>();
    return { charged: existing.charged, free: existing.charged === 0, balance: row?.balance ?? 0 };
  }

  // 原子抢占首单免费资格：ON CONFLICT DO NOTHING 只有第一个请求返回 changes=1
  const first = await db
    .prepare("INSERT INTO bill_studio_free(user_id) VALUES(?) ON CONFLICT(user_id) DO NOTHING")
    .bind(userId)
    .run();
  const isFree = (first.meta?.changes ?? 0) > 0;

  const statements = [...pointsExpiryStatements(db, userId)];
  if (!isFree) {
    // 条件扣减：余额不足不写账本
    statements.push(
      db
        .prepare(
          `INSERT INTO points_ledger(user_id,biz_type,biz_key,amount,balance_after,balance_delta,remark)
           SELECT ?,?,?,?,points.balance - ?, -?, '账单工坊免水印下载'
           FROM sys_user_points AS points
           WHERE points.user_id = ? AND points.balance >= ?
           ON CONFLICT(biz_type,biz_key) DO NOTHING`,
        )
        .bind(userId, BIZ_TYPE, bizKey, EXPORT_PRICE_MILLI, EXPORT_PRICE_MILLI,
          EXPORT_PRICE_MILLI, userId, EXPORT_PRICE_MILLI),
    );
  }
  await db.batch(statements);
  if (!isFree) {
    // 以账本为准判定条件扣减是否落地（不依赖 batch 的 meta.changes）
    const charged = await db
      .prepare("SELECT 1 FROM points_ledger WHERE biz_type=? AND biz_key=? AND user_id=?")
      .bind(BIZ_TYPE, bizKey, userId)
      .first();
    if (!charged) {
      const retry = await db
        .prepare("SELECT charged FROM bill_studio_download WHERE biz_key=? AND user_id=?")
        .bind(bizKey, userId)
        .first<{ charged: number }>();
      const row = await db
        .prepare("SELECT balance FROM sys_user_points WHERE user_id=?")
        .bind(userId)
        .first<{ balance: number }>();
      if (retry) return { charged: retry.charged, free: retry.charged === 0, balance: row?.balance ?? 0 };
      return apiError(402, "账户积分不足");
    }
  }
  await db
    .prepare(
      "INSERT INTO bill_studio_download(biz_key,user_id,slug,format,charged) VALUES(?,?,?,?,?) ON CONFLICT(biz_key) DO NOTHING",
    )
    .bind(bizKey, userId, slug, format, isFree ? 0 : EXPORT_PRICE_MILLI)
    .run();
  const row = await db
    .prepare("SELECT balance FROM sys_user_points WHERE user_id=?")
    .bind(userId)
    .first<{ balance: number }>();
  return { charged: isFree ? 0 : EXPORT_PRICE_MILLI, free: isFree, balance: row?.balance ?? 0 };
}

export async function handleBillStudioRequest(
  request: Request,
  env: BillStudioEnvironment,
  resolveUser: ResolveUser,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/api/bill-studio/")) return null;

  // 模板库清单公开，便于未登录用户浏览 43 套模板
  if (path === "/api/bill-studio/templates" && request.method === "GET") {
    return success({ templates: BILL_STUDIO_TEMPLATES, priceMilli: EXPORT_PRICE_MILLI, freeFirst: true });
  }

  const user = await resolveUser(request);
  if (user instanceof Response) return user;

  if (path === "/api/bill-studio/entitlement" && request.method === "GET") {
    const row = await env.DB
      .prepare("SELECT 1 FROM bill_studio_free WHERE user_id=?")
      .bind(user.id)
      .first();
    const balance = await env.DB
      .prepare("SELECT balance FROM sys_user_points WHERE user_id=?")
      .bind(user.id)
      .first<{ balance: number }>();
    return success({
      freeAvailable: !row,
      priceMilli: EXPORT_PRICE_MILLI,
      balance: balance?.balance ?? 0,
    });
  }

  if (request.method !== "POST") return apiError(404, "Not Found");
  const body = await readJsonObject(request, MAX_BODY);
  if (body instanceof Response) return body;

  if (path === "/api/bill-studio/fields") {
    if (!validSlug(body.slug)) return apiError(400, "模板不存在");
    const upstream = await rendererCall(env, "/fields", { slug: body.slug });
    if (!upstream.ok) return apiError(502, "账单排版服务暂不可用");
    return success(await upstream.json());
  }

  if (path === "/api/bill-studio/preview") {
    if (!validSlug(body.slug)) return apiError(400, "模板不存在");
    const fields = validFields(body.fields);
    if (!fields) return apiError(400, "请求内容格式不正确");
    // 预览固定带水印、PNG，免费
    const upstream = await rendererCall(env, "/render", {
      slug: body.slug,
      fields,
      watermark: true,
      format: "png",
    });
    if (!upstream.ok) return apiError(502, "账单预览生成失败，请重试");
    const data = await upstream.json() as Record<string, unknown>;
    return success({ slug: body.slug, mime: data.mime, pages: data.pages, base64: data.base64 });
  }

  if (path === "/api/bill-studio/export") {
    if (!validSlug(body.slug)) return apiError(400, "模板不存在");
    if (body.format !== "pdf" && body.format !== "png") return apiError(400, "导出格式不正确");
    if (!validBizKey(body.bizKey)) return apiError(400, "请求内容格式不正确");
    const fields = validFields(body.fields);
    if (!fields) return apiError(400, "请求内容格式不正确");

    const ledgerKey = `${body.slug}:${body.format}:${body.bizKey}`;
    const charge = await chargeExport(env.DB, user.id, ledgerKey, body.slug, body.format);
    if (charge instanceof Response) return charge;

    const upstream = await rendererCall(env, "/render", {
      slug: body.slug,
      fields,
      watermark: false,
      format: body.format,
    });
    if (!upstream.ok) {
      // 出图失败：仅对本次实际扣费做幂等退款，并清除幂等账以便用户重试
      if (charge.charged > 0) {
        try {
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO points_ledger(user_id,biz_type,biz_key,amount,balance_after,balance_delta,remark)
               SELECT ?,?,?,?,points.balance + ?,?,'账单工坊出图失败退款'
               FROM sys_user_points AS points WHERE points.user_id=?
               ON CONFLICT(biz_type,biz_key) DO NOTHING`,
            ).bind(user.id, BIZ_TYPE, `refund:${ledgerKey}`, charge.charged,
              charge.charged, charge.charged, user.id),
            env.DB.prepare("DELETE FROM bill_studio_download WHERE biz_key=? AND user_id=?")
              .bind(ledgerKey, user.id),
          ]);
        } catch (error) {
          console.error("bill-studio.refund-failed", { userId: user.id, bizKey: body.bizKey, error });
        }
      }
      return apiError(502, "账单文件生成失败，积分已退回");
    }
    const data = await upstream.json() as Record<string, unknown>;
    return success({
      slug: body.slug,
      format: body.format,
      mime: data.mime,
      pages: data.pages,
      base64: data.base64,
      charged: charge.charged,
      free: charge.free,
      balance: charge.balance,
    });
  }

  return null;
}
