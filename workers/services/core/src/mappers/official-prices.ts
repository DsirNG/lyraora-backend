export const feeds = {
  GLM: "https://docs.bigmodel.cn/cn/guide/start/pricing.md",
  OpenAI: "https://developers.openai.com/api/docs/pricing/",
  Qwen: "https://www.alibabacloud.com/help/en/model-studio/model-pricing",
  Kimi: "https://platform.kimi.com/docs/pricing/chat",
  Grok: "https://docs.x.ai/developers/models",
};
export type Vendor = keyof typeof feeds;
export type Quote = {
  model: string;
  currency: string;
  tier: string;
  rates: (number | null)[];
};
const price = (s: string) =>
  /^[$¥￥]?\d+(\.\d+)?$/.test(s) ? Number(s.replace(/^[$¥￥]/, "")) : NaN;
export function parsePrices(v: Vendor, raw: string) {
  const items = new Map<string, Quote>();
  const ambiguous = new Set<string>();
  function add(
    model: string,
    currency: string,
    tier: string,
    rates: (number | null)[],
  ) {
    model = model.toLowerCase();
    if (
      !/^(glm-|gpt-|qwen|kimi-|grok-)[a-z0-9.-]{1,100}$/.test(model) ||
      /image|video|audio|realtime|vision|tts/.test(model) ||
      rates.some(
        (x) => x !== null && (!Number.isFinite(x) || x < 0 || x > 10000),
      ) ||
      !rates[0] ||
      !rates[1]
    )
      return;
    const quote = { model, currency, tier, rates };
    if (
      items.has(model) &&
      JSON.stringify(items.get(model)) !== JSON.stringify(quote)
    )
      ambiguous.add(model);
    items.set(model, quote);
  }
  if (v === "GLM") {
    let valid = false;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("|")) {
        valid = false;
        continue;
      }
      const c = line
        .split("|")
        .slice(1, -1)
        .map((x) => x.trim());
      if (c[0] === "模型名称")
        valid =
          /输入单价（元\/百万/.test(c[2]) &&
          /输出单价（元\/百万/.test(c[3]) &&
          /缓存命中/.test(c[5]);
      if (valid && /^glm-/i.test(c[0]))
        add(c[0], "CNY", "标准", [price(c[2]), price(c[3]), price(c[5]), null]);
    }
  } else {
    const text = (x: string) =>
      x
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    for (const match of raw.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
      const rows = Array.from(
        match[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi),
        (row) =>
          Array.from(
            row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
            (m) => text(m[1]),
          ),
      );
      const header = rows[0]?.join(" ") || "";
      const context = text(
        raw.slice(Math.max(0, match.index! - 1800), match.index),
      );
      for (const c of rows.slice(1)) {
        if (
          v === "Qwen" &&
          /1 million tokens/i.test(text(match[1])) &&
          c.includes("Global") &&
          c.some((x) => /0(?:&lt;|<)Token≤1M/.test(x))
        ) {
          const prices = c.filter((s) => /^\$[\d.]+$/.test(s)).map(price);
          if (prices.length === 2 && /^qwen[\w.-]+\s/i.test(c[0]))
            add(c[0].split(" ")[0], "USD", "Global 0–1M", [
              ...prices,
              null,
              null,
            ]);
        }
        if (
          (v === "OpenAI" || v === "Grok") &&
          /Standard/i.test(context) &&
          /1M tokens|million tokens/i.test(context + " " + header) &&
          /^Model Input Cached input Output$/i.test(header) &&
          c.length === 4 &&
          c[0].startsWith(v === "Grok" ? "grok-" : "gpt-") &&
          c.slice(1).every((x) => x.startsWith("$"))
        )
          add(c[0], "USD", "Standard", [
            price(c[1]),
            price(c[3]),
            price(c[2]),
            null,
          ]);
        if (
          v === "Kimi" &&
          /百万|MTok/.test(header + context) &&
          /^模型.*输入.*输出.*缓存命中.*5min/i.test(header) &&
          c.length === 5 &&
          c[0].startsWith("kimi-") &&
          c.slice(1).every((x) => /^[¥￥]/.test(x))
        )
          add(c[0], "CNY", "5min", c.slice(1).map(price));
      }
    }
  }
  return [...items.values()]
    .filter((q) => !ambiguous.has(q.model))
    .slice(0, 80);
}
export async function officialText(url: string) {
  const r = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(13000),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const raw = await r.text();
  if (raw.length > 5000000) throw new Error("size");
  return raw;
}
export async function exchange() {
  const xml = await officialText(
    "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
  );
  const rate = (s: string) =>
    Number(
      xml.match(new RegExp(`currency=['"]${s}['"] rate=['"]([0-9.]+)`))?.[1],
    );
  const value = rate("CNY") / rate("USD");
  const age =
    Date.now() - Date.parse(xml.match(/time=['"]([\d-]+)/)?.[1] || "");
  if (!(age >= 0 && age < 7 * 86400000 && value > 4 && value < 12))
    throw new Error("rate");
  return value;
}
