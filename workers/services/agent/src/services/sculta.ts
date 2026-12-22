import type { WorkerServiceBinding } from "@dinqor/worker-runtime";
import { AgentToolExecutionError, type AgentTool } from "./agent-tool-runtime.js";

const triple = { type: "array", minItems: 3, maxItems: 3, items: { type: "number" } };
export const modelDefinition = {
  name: "generate_3d_model", readOnly: false,
  manifest: {
    category: "modeling", brief: "生成和修改实体3D模型",
    aliases: ["3D建模","三维建模","3D printing","Sculta","LyraForm"],
    accepts: ["text","model_3d"], produces: ["model_3d"],
    risk: {readOnly:false,billable:"unknown",effect:"workspace"},
  } as const,
  description: "用 LyraForm 3D 生成可旋转、可下载 GLB/STL 的实体 3D 模型。毫米，Z 向上，基元中心 at，rot 是 XYZ 欧拉角（度），先旋转后平移。首件 add，依序 add 并集或 cut 减孔，连接处略重叠。修改时提交完整的新版本。最后单独调用。",
  parameters: { type: "object", additionalProperties: false, required: ["name","parts"], properties: {
    name: {type:"string",maxLength:60}, color: {...triple, description:"RGB 0–1"},
    parts: { type:"array", minItems:1, maxItems:20, items:{type:"object", additionalProperties:false,
      required:["shape","size","at"], properties:{
        shape:{type:"string",enum:["box","cyl","cone","sphere"]},
        size:{type:"array",minItems:1,maxItems:3,items:{type:"number",minimum:0.01,maximum:2000},
          description:"box [X,Y,Z]；cyl [半径,高度]；cone [底半径,顶半径,高度]；sphere [半径]"},
        op:{type:"string",enum:["add","cut"]}, at:triple, rot:triple,
      } } },
  } },
};

export async function mesh(binding:WorkerServiceBinding, model:unknown, format:"glb"|"stl", signal?:AbortSignal) {
  const body = JSON.stringify(model);
  if (!body || body.length > 8000) throw new AgentToolExecutionError("INVALID_INPUT","Invalid model size");
  const response = await binding.fetch(new Request("https://sculta.internal/"+format,{method:"POST",body,signal}));
  if (!response.ok) throw new AgentToolExecutionError("INVALID_INPUT","Invalid 3D geometry. Check dimensions and simplify operations.");
  return response;
}

export function createModelTool(binding:WorkerServiceBinding): AgentTool {
  return {
    definition:()=>modelDefinition,
    async execute(ctx,args) {
      const { parts, color } = args;
      const model = { parts, color };
      const response = await mesh(binding,model,"glb",ctx.signal);
      await response.body?.cancel();
      const name = typeof args.name === "string" ? args.name.slice(0,60) : "LyraForm 3D";
      const artifact = {type:"artifact",kind:"code",format:"text",framework:"LyraForm 3D",name,
        id:`model-${ctx.conversationId}-${ctx.runVersion}-${ctx.invocationId}`,entry:"model.lyraform.json",
        files:[{path:"model.lyraform.json",language:"lyraform",contentType:"application/json",content:JSON.stringify(model)}]};
      return {ok:true,data:{fileCount:1,artifact,hint:"3D model ready. Open preview for GLB/STL."}};
    }
  };
}
