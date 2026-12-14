import type { HotTopic } from "../interfaces/hot-topics.js";

// Shared entities narrow the search before cosine comparison. Generic AI terms are not identities.
function signature(title: string) {
  const original = title.normalize("NFKC").toLowerCase();
  const text = original
    .replace(/英伟达/g," nvidia ").replace(/微软/g," microsoft ").replace(/谷歌/g," google ")
    .replace(/苹果公司/g," apple ").replace(/通义千问/g," qwen ").replace(/深度求索/g," deepseek ")
    .replace(/(gpt|claude|gemini|qwen|llama|deepseek)[- ](?=\d)/g,"$1");
  const ignore = new Set(["the","and","new","for","from","with","its","llm","model","launches","release","releases","announces","update","open","source","github","today"]);
  const entities = (text.match(/[a-z][a-z0-9.\-]{2,}/g) ?? []).map(x=>x.replace(/[.-]+$/, "")).filter(x=>!ignore.has(x));
  const action = [ /开源|open[- ]sources?\b/, /停服|下线|shuts? down|discontinued/, /涨价|price hike|raises? prices/,
    /降价|price cut|cuts? prices/, /收购|acquires?|acquisition/, /发布|推出|上线|launch(?:es|ed)?|releases?|announc(?:es|ed)/ ].findIndex(re=>re.test(text));
  return { entities, action, negated: /辟谣|否认|不实|并未|未曾|谣言|\b(?:fake|not|denies|rumor|rumour|false)\b/.test(text), han: /\p{Script=Han}/u.test(original), numbers: (text.match(/\d+(?:\.\d+)*/g) ?? []).join("/") };
}

export function clusterEvents<T extends { t: HotTopic }>(rows: T[], vectors: Map<string, number[]> | undefined) {
  const groups: { rows:T[]; signature:ReturnType<typeof signature>; kind:"title"|"bilingual"|"vector" }[] = [];
  const exact = new Map<string, typeof groups[number]>();
  for (const row of rows) {
    const { title, platform } = row.t;
    const key = title.normalize("NFKC").toLowerCase().replace(/[\s#＃！!？?，,。]+/gu, "");
    if (!key) continue;
    const sig = signature(title);
    let group = exact.get(key);
    if (!group && sig.entities.length) for (const candidate of groups) {
      const ref = candidate.signature;
      if (sig.negated || ref.negated || sig.han === ref.han || sig.numbers !== ref.numbers || candidate.rows.some(r=>r.t.platform === platform)) continue;
      const common = sig.entities.filter(x=>ref.entities.includes(x));
      if (!common.length || sig.action !== ref.action) continue;
      const lhs = vectors?.get(title), rhs = vectors?.get(candidate.rows[0].t.title);
      const similarity = lhs && rhs ? lhs.reduce((sum,x,k)=>sum+x*rhs[k],0) : 0;
      const keyed = sig.action >= 0 && (common.some(x=>/\d/.test(x)) || new Set(common).size >= 2);
      if (!keyed && similarity < 0.88) continue;
      group = candidate;
      group.kind = keyed ? "bilingual" : "vector";
      break;
    }
    if (!group) {
      group = { rows: [], signature: sig, kind: "title" };
      groups.push(group);
    }
    exact.set(key, group);
    if (!group.rows.some(r=>r.t.platform === platform)) group.rows.push(row);
  }
  return groups;
}
