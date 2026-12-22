import {apiError,type WorkerServiceBinding} from "@dinqor/worker-runtime";
import {mesh} from "../services/sculta.js";
import {AgentToolExecutionError} from "../services/agent-tool-runtime.js";

export async function exportModel(request:Request,binding:WorkerServiceBinding|undefined,resolveUser:()=>Promise<number|Response>){
  const user = await resolveUser();
  if(user instanceof Response) return user;
  if(!binding) return apiError(503,"3D service unavailable");
  const reader=request.body?.getReader();
  if(!reader) return apiError(400,"Missing model");
  const decoder=new TextDecoder();
  let raw="", size=0;
  try {
    for(;;){
      const {value,done}=await reader.read();
      if(done) break;
      size+=value.length;
      if(size>16384){ await reader.cancel(); return apiError(413,"Model too large"); }
      raw+=decoder.decode(value,{stream:true});
    }
    const payload=JSON.parse(raw+decoder.decode());
    if(payload?.format!=="glb" && payload?.format!=="stl") return apiError(400,"Invalid model format");
    return await mesh(binding,payload.model,payload.format,request.signal);
  } catch(error){
    return error instanceof SyntaxError || error instanceof AgentToolExecutionError
      ? apiError(400,"Invalid 3D model") : apiError(503,"3D service unavailable");
  }
}
