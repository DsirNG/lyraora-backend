import type {AgentModelEndpoint} from "../interfaces/agent-model-gateway.js";
import type {AgentInputMessage} from "./agent-context-engine.js";
import type {AgentModelToolCall} from "./agent-tool-batch.js";

type Item = Record<string, unknown>;
const record = (v:unknown): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
const MAX_OPAQUE_CHARS = 256_000;
export interface ResponseHistory {
  provider: number;
  model: string;
  base: string;
  items: Item[];
  overhead: number;
}

/** Only retain transient item data returned by the same endpoint. Never checkpoint it. */
export class ResponseHistoryCollector {
  private items = new Map<number, Item>();
  private invalid = false;
  private size = 0;

  accept(event:Item) {
    if (this.invalid) return;
    if (event.type === "response.completed" && record(event.response)
      && Array.isArray(event.response.output) && event.response.output.length) {
      this.items.clear();
      this.size = 0;
      event.response.output.forEach((item, index) => this.add(index, item));
    } else if (event.type === "response.output_item.done") {
      this.add(event.output_index, event.item);
    }
  }

  private add(index:unknown, raw:unknown) {
    if (this.invalid) return;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= 512 || !record(raw)) {
      this.invalid = true;
      return;
    }
    const id = typeof raw.id === "string" ? raw.id : undefined;
    if (raw.type === "function_call" && typeof raw.call_id === "string" && raw.call_id) {
      this.items.set(index, {type:"function_call", id, call_id:raw.call_id, name:raw.name, arguments:raw.arguments});
      return;
    }
    if (raw.type === "reasoning" && typeof raw.encrypted_content === "string" && raw.encrypted_content) {
      const summary = Array.isArray(raw.summary) ? raw.summary.flatMap(p =>
        record(p) && p.type === "summary_text" && typeof p.text === "string" ? [{type:"summary_text",text:p.text}] : []) : [];
      this.size += raw.encrypted_content.length + JSON.stringify(summary).length;
      if (this.size <= MAX_OPAQUE_CHARS) {
        this.items.set(index, {type:"reasoning", id, summary, encrypted_content:raw.encrypted_content});
        return;
      }
    }
    if (raw.type === "message" && raw.role === "assistant" && Array.isArray(raw.content)
        && raw.content.every(p=>record(p) && p.type === "output_text" && typeof p.text === "string")) {
      const text = raw.content.map(p=>p.text).join("");
      this.size += text.length;
      if (this.size <= MAX_OPAQUE_CHARS) {
        this.items.set(index, {role:"assistant", content:text});
        return;
      }
    }
    // A partial sequence can invalidate the reasoning chain or create an orphan output.
    this.invalid = true;
  }

  finish(endpoint:AgentModelEndpoint, calls:AgentModelToolCall[]):ResponseHistory|undefined {
    if (this.invalid || !calls.length || endpoint.context?.nativeToolHistory === false) return;
    const items = [...this.items.entries()].sort(([a],[b])=>a-b).map(([,item])=>item);
    if (!items.some(item=>item.type==="reasoning") && endpoint.context?.nativeToolHistory !== true) return;
    if (!matchCalls(items,calls)) return;
    return {items,model:endpoint.model,provider:endpoint.providerId,base:endpoint.baseUrl,overhead:this.size};
  }
}

function matchCalls(items:Item[], calls:AgentModelToolCall[]) {
  const functions = items.filter(item=>item.type === "function_call");
  return functions.length === calls.length && new Set(calls.map(c=>c.callId)).size === calls.length
    && calls.every((c,i)=>c.callId && c.callId === functions[i].call_id &&
      c.name === functions[i].name && c.arguments === functions[i].arguments);
}

/** Only pair complete, unmodified batches. Compression and failover retain the text fallback. */
export function nativeHistory(endpoint:AgentModelEndpoint, messages:AgentInputMessage[], spareTokens=Infinity) {
  const items = new Map<AgentInputMessage,Item[]>();
  if (endpoint.apiStyle !== "RESPONSES" || endpoint.context?.nativeToolHistory === false) return items;
  // The existing context estimate already includes call arguments and tool outputs.
  // Reserve extra room for encrypted data and summaries, falling back to compact text when tight.
  let remaining = Math.min(MAX_OPAQUE_CHARS, spareTokens, (endpoint.context?.window ?? 128_000) * 2);
  for (let i=messages.length-1; i>=0; i--) {
    const row = messages[i];
    const {responseHistory: history, toolCalls: calls} = row;
    if (!history || !calls?.length || history.provider !== endpoint.providerId ||
        history.base !== endpoint.baseUrl || history.model !== endpoint.model || history.overhead > remaining ||
        !matchCalls(history.items,calls)) continue;
    const outputs = messages.slice(i+1,i+1+calls.length);
    if (!calls.every((c,j)=>outputs[j]?.role === "tool" && c.callId === outputs[j].toolCallId)) continue;
    remaining -= history.overhead;
    items.set(row,history.items);
    for (const output of outputs) items.set(output,[{type:"function_call_output",call_id:output.toolCallId,output:output.content}]);
  }
  return items;
}
