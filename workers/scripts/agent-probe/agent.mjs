import agent from '../../services/agent/src/index.ts';
import {CoreModelGatewayMapper} from '../../services/agent/src/mappers/core-model-gateway-mapper.ts';
import {live, result, listPath} from './common.mjs';

// No pass-through: rebuild one GET with no caller-projected user id, never return database rows.
export default {async fetch(req,env,ctx) {
  const url=new URL(req.url);
  if (!live(env) || !env.DB || req.method!=='GET' || url.pathname!==listPath || url.search) return result(404);
  const headers=new Headers();
  for (const key of ['authorization','x-dinqor-service-token']) {
    const value=req.headers.get(key);
    if (value) headers.set(key,value);
  }
  const response=await agent.fetch(new Request(url,{headers}),env,ctx);
  if (!response.ok) return result(response.status);
  const body=await response.json();
  if (body.code!==200 || !Array.isArray(body.data?.items) || body.data.items.length!==0) return result(409);
  const models=await new CoreModelGatewayMapper(env).candidates();
  return result(200,{empty:true,models:models.managed && models.endpoints.length===0});
}};
