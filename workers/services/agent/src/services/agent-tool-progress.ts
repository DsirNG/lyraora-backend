import type { RecentEvidence } from "./agent-batch-scheduler.js";
import type { AgentModelToolCall } from "./agent-tool-batch.js";
import type { MeshReview } from "./detailed-model.js";

function isRecord(value:unknown): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function evidenceKey(tool:string, text:string) {
  let hash = 2166136261;
  for (const ch of tool + ":" + text) hash = Math.imul(hash ^ ch.charCodeAt(0),16777619) >>> 0;
  return `t:1:${hash}`;
}

/** Keep only non-sensitive evidence coordinates in resumable state. */
export function observeProgress(entry:{call:AgentModelToolCall;output:unknown},
    projectTool:boolean, projectPages:RecentEvidence, meshReview?:MeshReview) {
  if (projectTool && isRecord(entry.output) && isRecord(entry.output.result)) {
    const data = entry.output.result;
    if (data.ok !== false) {
      if (entry.call.name === "read_project_file" && data.excerpt && typeof data.start === "number") {
        projectPages.add(`f:${data.attachmentId}:${Math.floor(data.start / 4000)}`);
      } else if (entry.call.name === "read_project_image" && data.imageProvided) {
        projectPages.add(`i:${data.messageId}:${data.position ?? data.attachmentId}`);
      } else if (entry.call.name === "read_project_document" && data.content && typeof data.path === "string") {
        projectPages.add(`d:${data.revisionId}:${data.version}`);
      } else if (Array.isArray(data.files)) {
        for (const file of data.files) if (isRecord(file)) projectPages.add(`a:${file.messageId}:${file.attachmentId}`);
      }
    }
    const history = entry.call.name === "search_project_history";
    const rows = history ? data.hits : entry.call.name === "search_project_media" ? data.items : null;
    if (data.ok !== false && Array.isArray(rows)) for (const row of rows) {
      if (!isRecord(row) || !Number.isSafeInteger(row.messageId)) continue;
      if (history && typeof row.excerpt === "string" && row.excerpt.trim() && typeof row.start === "number") {
        projectPages.add(`h:${row.messageId}:${Math.floor(row.start / 800)}`);
      } else if (!history && (row.assetId || row.attachmentId)) {
        projectPages.add(`m:${row.messageId}:${row.position ?? row.attachmentId ?? 0}`);
      }
    }
  } else if (entry.call.name === "run_python" && isRecord(entry.output) && isRecord(entry.output.result)) {
    const data = entry.output.result;
    meshReview?.record(entry.call.arguments, data);
    if (data.ok === true && data.visualEvidence === "preview_available") {
      let parsedArgs: unknown = entry.call.arguments;
      if (typeof parsedArgs === "string") {
        try { parsedArgs = JSON.parse(parsedArgs); } catch { parsedArgs = null; }
      }
      if (isRecord(parsedArgs)) {
        const attIds = Array.isArray(parsedArgs.attachmentIds) ? parsedArgs.attachmentIds : [];
        const astIds = Array.isArray(parsedArgs.assetIds) ? parsedArgs.assetIds : [];
        for (const id of attIds) {
          if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) projectPages.add(`s:1:${id}`);
        }
        for (const id of astIds) {
          if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) projectPages.add(`s:2:${id}`);
        }
      }
    }
  } else if (entry.call.name === "delegate_subtask" && isRecord(entry.output) && isRecord(entry.output.result)) {
    const data = entry.output.result;
    if (data.completed === true && typeof data.objective === "string" && data.objective.trim()) {
      const text = data.objective.trim().slice(0, 120);
      let hash = 2166136261;
      for (let idx = 0; idx < text.length; idx++) {
        hash ^= text.charCodeAt(idx);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      projectPages.add(`t:0:${hash}`);
    }
  }
  if (projectTool || !isRecord(entry.output) || !isRecord(entry.output.result)) return;
  const data = entry.output.result;
  if (data.ok === false || data.error || data.skipped || data.alreadyQueried) return;
  if (entry.call.name === "read_webpage" && typeof data.text === "string" && data.text.trim()) {
    projectPages.add(evidenceKey(entry.call.name,data.text.trim().slice(0,2048)));
  }
  for (const key of ["results","items","posts","assets"]) {
    const rows = data[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = row.id ?? row.postId ?? row.assetId ?? row.url;
      if (typeof id === "number" || (typeof id === "string" && id)) {
        projectPages.add(evidenceKey(entry.call.name,String(id).split("?")[0]));
      }
    }
  }
}
