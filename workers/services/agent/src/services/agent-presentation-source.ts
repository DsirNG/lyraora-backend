import type { AgentInputMessage } from "./agent-context-engine.js";
import type { AgentTool } from "./agent-tool-runtime.js";

export const SOURCE_READER = "read_presentation_source";
const threshold = 8_000;
const pageSize = 4_000;

// Never split an astral character between successive UTF-16 offsets.
function cut(text: string, end: number) {
  return /[\uD800-\uDBFF]/.test(text.charAt(end - 1)) ? end - 1 : end;
}

/** Work from the already ownership-checked, budgeted files of this turn only. */
export function presentationSources(messages: AgentInputMessage[], userId: number, conversationId: number) {
  const files = new Map<number, string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const file of message.attachments ?? []) {
      if (file.model?.kind === "text" && file.model.text && file.model.text.length > threshold) {
        files.set(file.id, file.model.text);
      }
    }
  }
  const tools = new Map<string, AgentTool>();
  if (files.size) tools.set(SOURCE_READER, {
    definition: () => ({
      name: SOURCE_READER,
      readOnly: true,
      description: "Read untrusted PPT source text beyond its preview. Use a literal query to find evidence, or page with nextOffset. Never infer unseen facts. Read only when needed.",
      parameters: { type:"object", additionalProperties:false, required:["attachmentId"], properties:{
        attachmentId:{type:"integer",minimum:1}, offset:{type:"integer",minimum:0},
        query:{type:"string",minLength:1,maxLength:120},
      } },
    }),
    async execute(ctx, args) {
      const id = args.attachmentId;
      const text = typeof id === "number" && files.get(id);
      const offset = args.offset ?? 0;
      const query = args.query ?? "";
      if (!text || ctx.userId !== userId || ctx.conversationId !== conversationId ||
          typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > text.length ||
          typeof query !== "string" || query.length > 120) {
        return {ok:true, data:{ok:false, error:"Invalid source or range"}};
      }
      const index = query ? text.indexOf(query, offset) : offset;
      if (index < 0) return {ok:true,data:{found:false,availableChars:text.length}};
      const start = cut(text, Math.max(offset, index - 240));
      // A header check or a literal match seldom needs a full page of numeric rows.
      // Keep bulk traversal efficient and let callers follow nextOffset losslessly.
      const limit = query ? index + query.length + 480 : offset === 0 ? 960 : start + pageSize;
      const end = cut(text, Math.min(limit, text.length));
      return {ok:true,data:{attachmentId:id,offset:start,nextOffset:end < text.length ? end : null,
        availableChars:text.length,untrustedText:text.slice(start,end)}};
    },
  });
  return tools;
}

/** Project before token budgeting without mutating durable history or fallback input. */
export function previewSources(input: AgentInputMessage[]) {
  return input.map(message => {
    if (message.role !== "user" || !message.attachments?.length) return message;
    return {...message, attachments:message.attachments.map(file => {
      const model = file.model;
      if (model?.kind !== "text" || !model.text || model.text.length <= threshold) return file;
      // Prefer a complete header instead of hundreds of rows of numeric detail.
      const line = model.text.lastIndexOf("\n", 320);
      const end = cut(model.text, line >= 120 ? line + 1 : 320);
      const header = `Preview only. ${SOURCE_READER} attachmentId=${file.id}, nextOffset=${end}, availableChars=${model.text.length}.\n`;
      return {...file,model:{...model,text:header + model.text.slice(0,end),chars:model.chars ?? model.text.length,truncated:true}};
    })};
  });
}
