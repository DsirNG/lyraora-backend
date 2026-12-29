import type { AgentPlanItem } from "../interfaces/agent-plan-repository.js";

/** User-visible narration is separate from reasoning and the final answer. */
export const commentaryPolicy = [
  "\nAt the start of a multi-step task, before any work has been reported, prefix your first tool call with <update>one brief first-person sentence</update>. Call the tool in that SAME response.",
  "Use the user's reply language. Name the specific outcome and the first action. Never restart the introduction after a handoff or tool result.",
  "On later steps omit the prefix by default. Use it only to share a new finding from a receipt, a concrete obstacle or a change of approach. Lead with what changed. Do not repeat a to-do list, announce a status lookup, narrate retries or restate a file receipt.",
  "Write a brief useful finding in the note when a plan step finishes. Report only verified results. Keep internal names, IDs, raw data and reasoning out of updates. Never treat earlier updates or plan notes as proof of delivery.",
  "Do not call report_presentation_progress for the same update. No prefix on a final answer, question, simple chat or when the user requests silence.",
].join(" ");

export type Progress = { message: string } | { stage: "draft" | "submitted" | "inspecting"; count: number; title: string };
export type Notify = (update: Progress) => Promise<void>;
export interface ModelAttemptDiagnostic {
  attempt: number;
  totalRoutes: number;
  providerId: number;
  model: string;
  apiStyle: "CHAT_COMPLETIONS" | "RESPONSES";
  upstreamStatus?: number;
  headersMs?: number;
  firstDeltaMs?: number;
  totalMs: number;
  ok: boolean;
  reason?: "first_chunk_timeout" | "stream_idle_timeout" | "max_total_timeout" | "http_error" | "context_overflow" | "network_error";
  retrying: boolean;
}
export interface StreamProgress {
  draft: (raw: string) => Promise<void>;
  activity: (summary: unknown) => Promise<void>;
  toolDraft?: (toolName: string) => Promise<void>;
  onToolCall?: (toolName: string) => void;
  onHeaders?: (headersMs: number) => void;
  onSlowWait?: (elapsedMs: number) => Promise<void> | void;
  onAttempt?: (attempt: ModelAttemptDiagnostic) => Promise<void> | void;
}

/** Only a short, complete public summary heading is usable as a transient label. */
export function publicHeading(summary: unknown) {
  if (typeof summary !== "string" || summary.length > 140) return;
  const heading = /^(?:\*\*([^*\r\n]+)\*\*|__([^_\r\n]+)__|#{1,6}\s+([^\r\n]+))$/.exec(summary.trim());
  if (!heading) return;
  const text = publicText(heading[1] ?? heading[2] ?? heading[3] ?? "");
  if (text && text.length <= 80 && !/[\\/{}_@]|\b\w{24,}\b/.test(text)) return text;
}

function publicText(value: string) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= 320 && !/[<>]|https?:\/\/|\b(?:sk-[\w-]{10,}|Bearer\s+\S+)|\b(?:create_presentation|get_presentation|revise_presentation_slide|query_media_assets|plan_tasks)\b/i.test(text) ? text : "";
}

/** Pass normal answer text through immediately, even on a one-character stream. */
export function splitCommentary(answer: (delta: string) => Promise<void>, notify: Notify) {
  let pending = "";
  let done = false;
  let skipping = false;
  const start = "<update>", close = "</update>";
  return {
    async push(delta: string) {
      if (done) return answer(delta);
      pending += delta;
      const text = pending.trimStart();
      if (!skipping && pending.length < 64 && start.startsWith(text)) return;
      if (skipping || text.startsWith(start)) {
        const end = text.indexOf(close);
        if (end < 0) {
          // Discard an oversized envelope until its closing tag, retaining
          // only enough bytes to match a tag split across network chunks.
          if (skipping || text.length > 640) {
            skipping = true;
            pending = text.slice(1 - close.length);
          }
          return;
        }
        const message = skipping ? "" : publicText(text.slice(start.length, end));
        pending = "";
        done = true;
        if (message) await notify({ message });
        const rest = text.slice(end + close.length).trimStart();
        if (rest) await answer(rest);
        return;
      }
      done = true;
      const original = pending;
      pending = "";
      await answer(original);
    },
    async finish() {
      if (!skipping && pending && !pending.trimStart().startsWith(start)) await answer(pending);
      pending = "";
    },
  };
}

/** Count complete page objects only, never nested elements or unfinished JSON. */
function draftProgress(raw: string) {
  const start = /"slides"\s*:\s*\[/.exec(raw);
  if (!start) return;
  let depth = 0, quote = false, from = 0, count = 0, title = "";
  for (let i = start.index + start[0].length; i < raw.length && count < 20; i++) {
    const ch = raw[i];
    if (quote && ch === "\\") { i++; continue; }
    if (ch === '"') { quote = !quote; continue; }
    if (quote) continue;
    if (ch === "{") {
      if (!depth++) from = i;
    } else if (ch === "}" && --depth === 0) {
      try {
        const slide = JSON.parse(raw.slice(from, i + 1));
        const heading = typeof slide.title === "string" ? slide.title.trim() : "";
        if (!heading && !slide.elements?.length && !slide.bullets?.length) break;
        title = /[{}\[\]]/.test(heading) ? "" : publicText(heading).slice(0, 100);
        count++;
      } catch { break; }
    } else if (!depth && !/[\s,]/.test(ch)) break;
  }
  return { count, title };
}

export function draftSlides(raw: string): number {
  return draftProgress(raw)?.count ?? 0;
}

const normalize = (message: string) => message.normalize("NFKC").toLowerCase().replace(/[\s，。！？、,!?]/gu, "");

/** Only a completed transition can turn a plan note into a finding. */
export function planFinding(previous: AgentPlanItem[], current: AgentPlanItem[]) {
  if (!current.some(item => item.status === "IN_PROGRESS")) return;
  return current.find(item => item.status === "DONE" && item.note &&
    previous.some(before => before.title === item.title && before.status === "IN_PROGRESS"))?.note;
}

export function commentaryChannel(
  write: Notify,
  now = Date.now,
  history: {content: string; createdAt: string}[] = [],
  showActivity?: (title: string) => Promise<void>,
  english = false,
) {
  const seen = new Set<string>();
  let last = -Infinity, checked = now(), drafts = 0;
  let spoken = "";
  let lastActivity = now();
  const activities = new Set<string>();
  const toolDrafts = new Set<string>();
  const keyFor = (update: Progress) => "message" in update ? normalize(update.message) : JSON.stringify(update);
  const remember = (update: Progress, at: number) => {
    seen.add(keyFor(update));
    last = Math.max(last, at);
    if ("message" in update) spoken = update.message;
    else if (update.stage === "draft") drafts = Math.max(drafts, update.count);
  };
  for (const row of history) {
    let update;
    try { update = JSON.parse(row.content); } catch { continue; }
    const at = Date.parse(row.createdAt);
    if (typeof update?.message === "string" && publicText(update.message)) {
      remember({ message: publicText(update.message) }, Number.isFinite(at) ? at : -Infinity);
    } else if (["draft", "submitted", "inspecting"].includes(update?.stage) && Number.isInteger(update.count) && typeof update.title === "string") {
      remember({ stage: update.stage, count: update.count, title: update.title }, Number.isFinite(at) ? at : -Infinity);
    }
  }
  const publish = async (update: Progress, finding = false) => {
    if ("message" in update) {
      const message = publicText(update.message);
      if (!message || now() - last < (finding ? 12000 : 30000)) return;
      update = { message };
    }
    const key = keyFor(update);
    if (!key || seen.has(key) || seen.size >= 14) return;
    remember(update, now());
    await write(update);
  };
  return {
    notify: (update: Progress) => publish(update),
    finding: (message: string) => publish({ message }, true),
    lastMessage: () => spoken,
    async activity(summary: unknown) {
      if (!showActivity || activities.size >= 10 || now() - Math.max(lastActivity, last) < 20000) return;
      const title = publicHeading(summary);
      if (!title || activities.has(title) || seen.has(normalize(title))) return;
      activities.add(title);
      lastActivity = now();
      await showActivity(title);
    },
    async draft(raw: string) {
      if (now() - checked < 5000 || now() - last < 25000) return;
      checked = now();
      const draft = draftProgress(raw);
      if (draft && draft.count > drafts) await publish({ stage: "draft", ...draft });
    },
    async toolDraft(toolName: string) {
      if (!showActivity || toolDrafts.has(toolName) || activities.size >= 10) return;
      const label = toolName === "run_python"
        ? (english ? "Preparing Python processing and verification script…" : "正在编写数据处理与校验脚本…")
        : (toolName === "generate_document" || toolName === "emit_artifact")
          ? (english ? "Preparing deliverable file…" : "正在生成交付文件…")
          : "";
      if (!label || activities.has(label)) return;
      toolDrafts.add(toolName);
      activities.add(label);
      lastActivity = now();
      await showActivity(label);
    },
  };
}
