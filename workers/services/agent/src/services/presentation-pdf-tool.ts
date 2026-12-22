import { PDFDocument } from "pdf-lib";
import type { AgentAttachmentService } from "./agent-attachment-service.js";
import type { PresentationPort } from "../interfaces/agent-presentation.js";
import { AgentToolExecutionError, type AgentTool } from "./agent-tool-runtime.js";

export const presentationPdfDefinition = {
  name: "export_presentation_pdf",
  manifest: {category:"presentation", traceAsTool:true, accepts:["presentation"], produces:["document"]} as const,
  description: "将当前会话已完成的 PPT 指定版本按原页序导出为图片型 PDF，保留预览版式，不含可选择文字。",
  parameters: {
    type:"object", required:["id","version"], additionalProperties:false,
    properties:{id:{type:"string",minLength:1,maxLength:128},version:{type:"integer",minimum:1}},
  },
};

export function presentationPdfTool(service:PresentationPort,
    attachments:Pick<AgentAttachmentService,"readOwnedBytes"|"upload">): AgentTool {
  return {
    definition:()=>({...presentationPdfDefinition,readOnly:false}),
    async execute(ctx,args) {
      ctx.signal.throwIfAborted();
      const deck = await service.action(ctx.userId,String(args.id),"get",{version:args.version});
      const previews = deck.files?.previews;
      if (deck.id !== args.id || deck.conversationId !== ctx.conversationId || deck.version !== args.version ||
          deck.status !== "completed" || !previews?.length || previews.length !== deck.deck.slides.length) {
        throw new AgentToolExecutionError("INVALID_INPUT","PPT 版本未完成或预览不完整");
      }
      const pdf = await PDFDocument.create();
      for (const preview of previews) {
        ctx.signal.throwIfAborted();
        const file = await attachments.readOwnedBytes(ctx.userId,preview.id,ctx.signal);
        if (file.contentType !== "image/png") throw new AgentToolExecutionError("INVALID_INPUT","PPT 预览格式无效");
        const image = await pdf.embedPng(file.bytes);
        await image.embed();
        const width = 960;
        const height = width * image.height / image.width;
        pdf.addPage([width,height]).drawImage(image,{x:0,y:0,width,height});
      }
      const bytes = await pdf.save();
      ctx.signal.throwIfAborted();
      const file = await attachments.upload(ctx.userId,{
        name:"presentation-v"+deck.version+".pdf",type:"application/pdf",size:bytes.byteLength,bytes,
      });
      return {ok:true,data:{fileCount:1,artifact:{
        id:`document-${ctx.conversationId}-${ctx.runVersion}-${ctx.invocationId}`,
        kind:"document",name:file.name,entry:file.name,
        files:[{path:file.name,content:"",language:"",contentType:file.contentType,url:file.url,size:file.size,attachmentId:file.id}],
      }}};
    },
  };
}
