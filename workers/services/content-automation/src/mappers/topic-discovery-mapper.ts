import type { HotTopicSourceResult, RawHotTopicItem } from "../interfaces/hot-topics.js";

const feeds = {
  github: ["GitHub Trending Daily", "https://github.com/trending?since=daily"],
  zhihudaily: ["知乎日报", "https://daily.zhihu.com/"],
  theverge: ["The Verge", "https://www.theverge.com/rss/index.xml"],
  arstechnica: ["Ars Technica", "https://feeds.arstechnica.com/arstechnica/index"],
  wired: ["WIRED", "https://www.wired.com/feed/rss"],
} as const;
type Source = keyof typeof feeds;

function clean(raw: string) {
  const entities: Record<string,string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, " ")
    .replace(/&(amp|quot|apos|lt|gt|nbsp|#\d+|#x[\da-f]+);/gi, (_, key: string) => {
      if (key[0] !== "#") return entities[key.toLowerCase()];
      const n = key[1] === "x" ? parseInt(key.slice(2),16) : Number(key.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }).replace(/\s+/g," ").trim().slice(0,300);
}

export function parseDiscovery(platform: Source, body: string, now: Date): RawHotTopicItem[] {
  const items: RawHotTopicItem[] = [];
  const base = { category: null, tag: null, hot: null, hotLabel: "" };
  if (platform === "github") {
    let rank = 0;
    for (const [card] of body.matchAll(/<article\b[^>]*>[\s\S]*?<\/article>/gi)) {
      rank++;
      const header = card.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1];
      const repo = header?.match(/\bhref="\/([\w.-]+\/[\w.-]+)"/i)?.[1];
      if (!repo || repo.split("/").some(p => /^\.+$/.test(p))) continue;
      const stars = card.match(/([\d,]+)\s+stars? today/i)?.[1];
      const hot = stars ? Number(stars.replaceAll(",", "")) : null;
      const description = clean(card.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "");
      items.push({ ...base, title: repo, rank, url: `https://github.com/${repo}`, category: description.slice(0,180) || null,
        hot, hotLabel: hot === null ? "" : `${hot} stars today` });
    }
  } else if (platform === "zhihudaily") {
    for (const [,id, fragment] of body.matchAll(/<a\b[^>]*href="\/story\/(\d+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const title = clean(fragment.match(/<span class="title">([\s\S]*?)<\/span>/)?.[1] ?? "");
      if (title) items.push({ ...base, title, rank: items.length+1, url: `https://daily.zhihu.com/story/${id}` });
    }
  } else {
    const host = { theverge: "www.theverge.com", arstechnica: "arstechnica.com", wired: "www.wired.com" }[platform];
    for (const [,entry] of body.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)) {
      const title = clean(entry.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
      const link = entry.match(/<link\b[^>]*href="([^"]+)"/i)?.[1] ?? entry.match(/<link>([^<]+)<\/link>/i)?.[1];
      const ms = Date.parse(entry.match(/<(?:published|pubDate)>([^<]+)/i)?.[1] ?? "");
      if (!title || !link || !Number.isFinite(ms) || ms > now.getTime() || now.getTime()-ms > 7*86400000) continue;
      let url: URL;
      try { url = new URL(link.replaceAll("&amp;", "&")); } catch { continue; }
      if (url.protocol !== "https:" || url.hostname !== host || url.username || url.password) continue;
      items.push({ ...base, title, rank: items.length+1, url: url.href, evidence: {publishedAt: new Date(ms).toISOString()} });
    }
  }
  return items.slice(0, 20);
}

export function discoverSources(fetchFn: (url: string, options: RequestInit) => Promise<Response>,
  timeout: number, clock: () => Date): Promise<HotTopicSourceResult[]> {
  return Promise.all((Object.keys(feeds) as Source[]).map(async (platform): Promise<HotTopicSourceResult> => {
    const [boardName, url] = feeds[platform];
    try {
      const response = await fetchFn(url, { signal: AbortSignal.timeout(timeout), redirect: "follow" });
      if (!response.ok || !response.body) throw new Error();
      let size = 0;
      const stream = response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
        transform(chunk, controller) {
          size += chunk.length;
          if (size > 1_500_000) throw new Error();
          controller.enqueue(chunk);
        },
      }));
      const body = await new Response(stream).text();
      const now = clock();
      const items = parseDiscovery(platform, body, now);
      if (!items.length) throw new Error();
      return { platform, ok:true, board:{platform,boardName,fetchedAt:now.toISOString(),items} };
    } catch {
      return { platform, ok:false, error: "discovery source unavailable or empty" };
    }
  }));
}

// Bluesky's public feed is a sample, not an ordinal chart. Join on DID, never on display names.
export async function blueskySamples(get: (url:string) => Promise<unknown>, now: Date): Promise<HotTopicSourceResult> {
  const platform = "bluesky";
  const api = "https://public.api.bsky.app/xrpc/app.bsky.";
  const feed = "at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot";
  type Post = { author:{did:string}; uri:string; likeCount:number; record:{text:string;createdAt:string}; labels?: unknown[] };
  try {
    const response = await get(`${api}feed.getFeed?feed=${encodeURIComponent(feed)}&limit=50`) as {feed:{post:Post}[]};
    const posts = response.feed.slice(0,50).map(r=>r?.post).filter(p=>{
      const time = Date.parse(p?.record?.createdAt);
      return /^did:plc:[a-z2-7]{24}$/.test(p?.author?.did) && typeof p.uri === "string"
        && p.uri.startsWith(`at://${p.author.did}/app.bsky.feed.post/`) && /^[a-z0-9]+$/.test(p.uri.split("/").pop() ?? "")
        && typeof p.record?.text === "string" && p.record.text.trim() && !p.labels?.length
        && Number.isSafeInteger(p.likeCount) && p.likeCount >= 100 && time <= now.getTime() && now.getTime()-time <= 7*86400000;
    });
    const ids = [...new Set(posts.map(p=>p.author.did))].slice(0,25);
    if (!ids.length) throw new Error();
    const url = new URL(`${api}actor.getProfiles`);
    for (const id of ids) url.searchParams.append("actors",id);
    const profiles = await get(url.href) as {profiles:{did:string;followersCount:number;labels?:unknown[]}[]};
    const counts = new Map(profiles.profiles.filter(p=>!p.labels?.length).map(p=>[p.did,p.followersCount]));
    const items: RawHotTopicItem[] = [];
    for (const p of posts) {
      const followers = counts.get(p.author.did);
      if (followers === undefined || !Number.isSafeInteger(followers) || followers < 0) continue;
      const authorUrl = `https://bsky.app/profile/${p.author.did}`;
      items.push({ title:p.record.text.replace(/\s+/g," ").trim().slice(0,160), rank:items.length+1,
        url:`${authorUrl}/post/${p.uri.split("/").pop()}`, category:null, tag:null, hot:null, hotLabel:"",
        evidence:{likes:p.likeCount, followers, authorUrl, publishedAt:new Date(p.record.createdAt).toISOString()} });
    }
    if (!items.length) throw new Error();
    return {platform,ok:true,board:{platform,boardName:"Bluesky What's Hot sample",fetchedAt:now.toISOString(),items}};
  } catch {
    return {platform,ok:false,error:"Bluesky paired samples unavailable"};
  }
}
