import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import type { StorybookRenderer } from "../interfaces/storybook-renderer.js";

export function storybookRenderer(env:Pick<AgentEnvironment,"STORYBOOK_SERVICE_URL"|"STORYBOOK_SERVICE_TOKEN">,
    send:typeof fetch=fetch):StorybookRenderer|undefined {
  const {STORYBOOK_SERVICE_URL:origin,STORYBOOK_SERVICE_TOKEN:token}=env;
  if(!token || !origin || !/^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1:8796)$/i.test(origin)) return;
  return {
    async render(book,signal) {
      const response=await send(origin+"/v1/movie",{
        method:"POST",signal,redirect:"error",
        headers:{"content-type":"application/json","x-dinqor-service-token":token},
        body:JSON.stringify(book),
      });
      const size=Number(response.headers.get("content-length"));
      if(!response.ok || response.headers.get("content-type")!=="video/mp4" ||
          !Number.isSafeInteger(size) || size<32 || size>20*1024*1024){
        await response.body?.cancel();
        throw new Error(response.status===422 ? "Shorten narration to under 95 seconds" : "Storybook render unavailable");
      }
      const bytes=new Uint8Array(await response.arrayBuffer());
      if(bytes.length!==size || new TextDecoder().decode(bytes.slice(4,8))!=="ftyp") throw new Error("Invalid MP4");
      return bytes;
    },
  };
}
