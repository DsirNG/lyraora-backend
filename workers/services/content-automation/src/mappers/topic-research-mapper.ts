import type { D1Binding } from "@dinqor/worker-runtime";
import type { PeerSample, PublishedSample, TopicAI, TopicResearchPort } from "../interfaces/topic-research.js";

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// A shared licensed feed, not a URL supplied by an agent. No account or search text is sent.
export async function readPeerFeed(endpoint: string): Promise<PeerSample[]> {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid feed");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2500) });
  if (!response.ok || !response.body) throw new Error("Feed unavailable");
  let bytes = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.length;
      if (bytes > 512_000) throw new Error("Oversized feed");
      controller.enqueue(chunk);
    },
  }));
  const data = await new Response(stream).json() as { items?: unknown[] };
  if (!Array.isArray(data?.items)) throw new Error("Invalid feed");
  const unique = new Map<string, PeerSample>();
  for (const raw of data.items.slice(0, 100)) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.title !== "string" || !r.title.trim() || typeof r.platform !== "string" || !r.platform.trim()
      || typeof r.url !== "string" || r.url.length > 1000 || typeof r.observedAt !== "string" || typeof r.publishedAt !== "string") continue;
    let link: URL;
    try { link = new URL(r.url); } catch { continue; }
    if (link.protocol !== "https:" || link.username || link.password) continue;
    link.hash = "";
    const observed = Date.parse(r.observedAt), published = Date.parse(r.publishedAt);
    if (!Number.isFinite(observed) || !Number.isFinite(published) || observed < published) continue;
    const previous = unique.get(link.href);
    if (previous && Date.parse(previous.observedAt) >= observed) continue;
    unique.set(link.href, {
      url: link.href, title: r.title.trim().slice(0, 180), platform: r.platform.trim().slice(0, 40),
      observedAt: new Date(observed).toISOString(), publishedAt: new Date(published).toISOString(),
      reads: count(r.reads), likes: count(r.likes), followers: count(r.followers),
      comments: Array.isArray(r.comments) ? r.comments.slice(0, 50).filter((c): c is string => typeof c === "string")
        .map(c => c.trim().slice(0, 240)).filter(Boolean) : [],
    });
  }
  return [...unique.values()];
}

export function topicResearch(db: D1Binding, ai?: TopicAI, endpoint?: string): TopicResearchPort {
  return {
    async posts(owner, own, since, until) {
      const rows = await db.prepare(`SELECT id, substr(title,1,180) AS title, views, published_at AS publishedAt
        FROM blog_post WHERE status=1 AND user_id ${own ? "=" : "<>"} ? AND published_at BETWEEN ? AND ?
        ORDER BY published_at DESC, id DESC LIMIT 80`).bind(owner, since, until).all<PublishedSample>();
      return rows.results;
    },
    peers: endpoint ? () => readPeerFeed(endpoint) : undefined,
    embed: ai ? async (text) => (await ai.run("@cf/baai/bge-m3", { text })).data : undefined,
  };
}
