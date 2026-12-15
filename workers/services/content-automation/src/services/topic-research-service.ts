import type { HotTopic, HotTopicPlatform } from "../interfaces/hot-topics.js";
import type { PeerSample, PublishedSample, TopicResearchPort } from "../interfaces/topic-research.js";

const DAY = 86_400_000;
const intents = [
  ["操作教程", /怎么|如何|教程|步骤|how (do|to|can)/i],
  ["成本与收费", /费用|价格|多少钱|付费|免费|price|cost/i],
  ["选购对比", /哪个好|怎么选|对比|区别|推荐|which|versus/i],
  ["故障解决", /报错|失败|不工作|打不开|解决|error|broken/i],
  ["适用条件", /支持吗|能不能|可以吗|适合|兼容|compatible/i],
] as const;

function peerEvidence({ comments, ...item }: PeerSample) {
  const unique = [...new Set(comments.map(c => c.normalize("NFKC").toLowerCase().trim()).filter(Boolean))];
  const demands = intents.map(([label, pattern]) => ({ label, count: unique.filter(c => pattern.test(c)).length }))
    .filter(d => d.count > 0).sort((a,b) => b.count - a.count);
  // Screening heuristic, not a platform percentile or a probability.
  const breakout = item.followers !== undefined && item.followers > 0 && item.followers <= 10_000
    && item.likes !== undefined && item.likes >= 100 && item.likes >= item.followers * 0.2;
  return { ...item, breakout, commentSample: unique.length, demands };
}

function normalize(v: number[]): number[] {
  if (!Array.isArray(v) || !v.length || v.length > 4096 || !v.every(Number.isFinite)) throw new Error("Invalid vector");
  const length = Math.sqrt(v.reduce((s,x) => s + x*x, 0));
  if (!Number.isFinite(length) || length === 0) throw new Error("Empty vector");
  return v.map(x => x / length);
}

async function similarities(subject: string, titles: string[], embed: NonNullable<TopicResearchPort["embed"]>) {
  const scores = new Map<string, number>();
  const unique = [...new Set(titles)];
  const queue = [...unique];
  const query = subject ? normalize((await embed([subject]))[0]) : undefined;
  const embeddings = new Map<string, number[]>();
  let size = query?.length;
  async function processBatches() {
    while (queue.length) {
      const batch = queue.splice(0, 32);
      const vectors = await embed(batch);
      if (vectors.length !== batch.length) throw new Error("Incomplete vectors");
      for (const [j, raw] of vectors.entries()) {
        const row = normalize(raw);
        size ??= row.length;
        if (row.length !== size) throw new Error("Inconsistent vectors");
        embeddings.set(batch[j], row);
        if (query) scores.set(batch[j], row.reduce((sum, x, k) => sum + x * query[k], 0));
      }
    }
  }
  await Promise.all([processBatches(), processBatches(), processBatches()]);
  return { scores, embeddings };
}

function median(values: number[]) {
  values.sort((a,b) => a-b);
  const mid = Math.floor(values.length/2);
  return (values[mid] + values[values.length - mid - 1])/2;
}

// Recompute on each query: new reads change the account baseline without storing a second user profile.
function tokensOf(title: string) {
  const tokens = new Set(title.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []);
  for (const m of title.matchAll(/(?=([\u4e00-\u9fff]{2}))/g)) {
    if (!/^(怎么|如何|什么|可以|为什么|一个|今天|推荐|相关|话题)$/.test(m[1])) tokens.add(m[1]);
  }
  return tokens;
}

function preference(posts: PublishedSample[], now: number) {
  const rates = posts.map(p => ({ tokens: tokensOf(p.title), rate: p.views / Math.max(1, (now-Date.parse(p.publishedAt))/DAY) }));
  const baseline = rates.length ? median(rates.map(r => r.rate)) : 0;
  return (title: string) => {
    if (rates.length < 5) return undefined;
    const tokens = [...tokensOf(title)];
    const related = rates.filter(r => tokens.some(t => r.tokens.has(t)));
    if (related.length < 2 || related.length === rates.length) return undefined;
    const typical = median(related.map(r => r.rate));
    const adjustment = Math.round(6 * (typical - baseline) / (typical + baseline + 1));
    return { samples: related.length, adjustment, medianDailyViews: +typical.toFixed(2), baselineDailyViews: +baseline.toFixed(2) };
  };
}

export async function researchTopics(port: TopicResearchPort, owner: number, now: number, subject: string,
  boards: HotTopic[], matches: (title: string, category?: string | null) => boolean, allowSemantic: boolean, platform?: HotTopicPlatform, news: {title:string; url:string; source:string; publishedAt?:string; fetchedAt:string}[] = [], samples: PeerSample[] = []) {
  const date = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
  const [own, others, feed] = await Promise.all([
    port.posts(owner, true, date(now-90*DAY), date(now-2*DAY)).catch(() => null),
    port.posts(owner, false, date(now-30*DAY), date(now)).catch(() => null),
    port.peers ? port.peers().catch(() => null) : undefined,
  ]);
  const native: PeerSample[] = boards.flatMap(t => {
    const e = t.evidence;
    if (!e || e.likes === undefined || e.followers === undefined) return [];
    return [{ title:t.title, url:t.url, platform:t.platform, observedAt:t.fetchedAt, ...e, comments:[] }];
  });
  const peers = [...new Map([...(feed ?? []), ...native, ...samples].map(p=>[p.url,p])).values()].filter(p => (!platform || p.platform === platform)
    && Date.parse(p.observedAt) <= now && Date.parse(p.observedAt) >= now-7*DAY
    && Date.parse(p.publishedAt) >= now-30*DAY);
  const local = others ?? [];
  const titles = (subject ? [...boards,...peers,...local,...news] : boards).map(x => x.title);
  let vectors: Awaited<ReturnType<typeof similarities>> | undefined;
  if (port.embed && titles.length) {
    const signal = AbortSignal.timeout(4000);
    const embed = port.embed;
    vectors = await Promise.race([
      similarities(subject, titles, async batch => { signal.throwIfAborted(); return embed(batch); }),
      new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
    ]).catch(() => undefined);
  }
  const scores = vectors?.scores;
  // Broad AI queries require stronger evidence than a generic single-term query.
  const threshold = /^(ai|人工智能)$/i.test(subject.normalize("NFKC")) ? 0.84 : 0.72;
  const relevant = (p: { title: string; category?: string | null }) => matches(p.title, p.category)
    || (allowSemantic && (scores?.get(p.title) ?? 0) >= threshold);
  const learn = preference(own ?? [], now);
  const ranked = boards.filter(relevant).map(t => {
    const history = learn(t.title);
    const similarity = scores?.get(t.title);
    const rankScore = t.score.total + (history?.adjustment ?? 0) + (similarity === undefined ? 0 : 8*similarity);
    return { t, history, similarity, rankScore };
  }).sort((a,b) => b.rankScore-a.rankScore || a.t.rank-b.t.rank);
  const site = local.filter(relevant).sort((a,b) => b.views-a.views);
  const external = peers.filter(relevant).map(p => ({ ...peerEvidence(p), history: learn(p.title) }))
    .sort((a,b) => Number(b.breakout)-Number(a.breakout)
      || (b.history?.adjustment ?? 0)-(a.history?.adjustment ?? 0)
      || b.commentSample-a.commentSample || (b.likes ?? 0)-(a.likes ?? 0));
  // Do not mix counters from different platforms, or count missing reads as zero.
  const readGroups = new Map<string, number[]>();
  for (const p of external) {
    if (p.reads === undefined) continue;
    const values = readGroups.get(p.platform) ?? [];
    values.push(p.reads);
    readGroups.set(p.platform, values);
  }
  const peerReads = [...readGroups].map(([platform, values]) => ({
    platform, samples: values.length, medianReads: median(values),
  })).sort((a, b) => b.samples - a.samples).slice(0, 10);
  const reports = news.filter(relevant).sort((a,b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  // Give each source a first slot before filling remaining slots by recency.
  const leads = [...new Set(reports.map(r => r.source))].map(source => reports.find(r => r.source === source)!);
  return {
    ranked, embeddings: vectors?.embeddings,
    evidence: {
      untrusted: true, retrieval: scores ? "hybrid" : "keyword", embedding: !port.embed ? "unconfigured" : scores ? "ok" : !titles.length ? "unused" : "unavailable",
      feed: feed === undefined ? "unconfigured" : feed === null ? "unavailable" : "ok",
      news: [...new Set([...leads,...reports])].slice(0, 8),
      measuredVideos: native.length, measuredPosts: samples.length, breakoutMatches: external.filter(x=>x.breakout).length, external: external.slice(0, 5), peerReads,
      site: { samples: others ? site.length : null, medianViews: site.length ? median(site.map(p => p.views)) : null,
        articles: site.slice(0, 4).map(p => ({ ...p, path: `/api/blog/posts/${p.id}` })) },
      ownSamples: own?.length ?? null,
    },
  };
}
