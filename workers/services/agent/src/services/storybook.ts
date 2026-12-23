import { validateAgainstJsonSchema } from "./agent-json-schema.js";
import { AgentToolExecutionError, type AgentTool } from "./agent-tool-runtime.js";

const choice = (...values:string[]) => ({type:"string",enum:values});
const line = (maxLength:number) => ({type:"string",minLength:1,maxLength,pattern:"\\S"});
const object = (properties:Record<string,unknown>, required=Object.keys(properties)) =>
  ({type:"object",additionalProperties:false,properties,required});
const list = (items:unknown) => ({type:"array",minItems:1,maxItems:12,items});
const scene = object({
  narration:line(96),
  place:choice("lake","hill","forest"),
  action:choice("walk","run","jump","look","wait"),
  light:choice("day","dawn","night"),
  focus:choice("moon","reflection","firefly","star"),
});
const title=line(48), language=choice("zh-CN","en-US"), actor=choice("fox","cat","rabbit");
const book=object({title,language,actor,scenes:{...list(scene),minItems:2}});
const patch=object({base:{type:"integer",minimum:1},title,language,actor,
  changes:list(object({page:{type:"integer",minimum:1,maximum:12},scene}))},["base"]);
type Book={actor:string;title:string;language:string;scenes:Record<string,unknown>[]};
type Source={base:number;book:Book};
function invalid(message:string):never {throw new AgentToolExecutionError("INVALID_INPUT",message);}

export function readStorybook(row?:{base:number;content:string}):Source|undefined {
  if (!row || row.content.length>20000) return;
  try {
    const data=JSON.parse(row.content);
    if (!validateAgainstJsonSchema(book,data)) return {base:row.base,book:data};
  } catch { return; }
}

export function storybookTools(load?:()=>Promise<Source|undefined>,
    renderer?:import("../interfaces/storybook-renderer.js").StorybookRenderer,
    attachments?:import("./agent-attachment-service.js").AgentAttachmentService):AgentTool[] {
  return ["create_storybook","edit_storybook"].map(name=>{
    const editing=name==="edit_storybook";
    const parameters=editing ? patch : book;
    return {
      definition:()=>({name,readOnly:false,timeoutMs:150000,parameters,
        manifest:{category:"storybook",traceAsTool:true,brief:editing?"修改 Storybook 视频":"生成 Storybook 视频",
          aliases:["AI Storybook","有声绘本","纸剧场"],produces:["storybook"],
          risk:{readOnly:false,billable:false,effect:"workspace"}},
        description:editing
          ? "Edit current AI Storybook. Copy base from current book data. Supply only changed title, actor, language or changes (1-based page with complete replacement scene). Preserve other pages."
          : "Create one continuous animated MP4 story with narration, music and subtitles. Use 4–8 connected shots with the same protagonist. Write short spoken lines, matching visible actions. Keep total under 200 Chinese characters or 130 English words. Use reflection only at a lake. Prefer one location and consistent light. End by resolving the action. Deliver once as the final tool.",
      }),
      async execute(ctx,args) {
        const error=validateAgainstJsonSchema(parameters,args);
        if(error) invalid(error);
        let data=args as unknown as Book;
        if(editing){
          const source=await load?.();
          if(!source || args.base!==source.base) invalid("Missing or stale storybook version");
          data=structuredClone(source.book);
          if(typeof args.title==="string") data.title=args.title;
          if(typeof args.language==="string") data.language=args.language;
          if(typeof args.actor==="string") data.actor=args.actor;
          const changed=new Set<number>();
          for(const {page,scene} of (args.changes??[]) as {page:number;scene:Book["scenes"][number]}[]){
            if(page>data.scenes.length || changed.has(page)) invalid("Invalid or duplicate page");
            changed.add(page);
            data.scenes[page-1]=scene;
          }
          if(JSON.stringify(data)===JSON.stringify(source.book)) invalid("No changes");
        }
        if(!renderer || !attachments) throw new AgentToolExecutionError("UNAVAILABLE","Storybook MP4 renderer is not configured");
        const bytes=await renderer.render(data,ctx.signal);
        const entry="Storybook.mp4";
        const video=await attachments.upload(ctx.userId,{name:entry,type:"video/mp4",size:bytes.byteLength,bytes},ctx.signal,"storybook");
        const artifact={type:"artifact",kind:"code",framework:"AI Storybook",format:"mp4",name:data.title,story:data,
          id:`storybook-${ctx.conversationId}-${ctx.runVersion}-${ctx.invocationId}`,entry,
          files:[{path:entry,language:"mp4",contentType:"video/mp4",attachmentId:video.id,size:video.size}]};
        return {ok:true,data:{fileCount:1,artifact,hint:"Continuous MP4 with narration, music and subtitles is ready."}};
      }
    };
  });
}
