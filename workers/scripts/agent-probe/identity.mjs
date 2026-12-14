import {verifyAccessToken, verifyServiceRequestToken} from '../../packages/runtime/src/index.ts';
import {live, result} from './common.mjs';

// Synthetic identity/model contract. Deliberately no database, production Core or vendor binding.
export default {async fetch(req,env) {
  if (!live(env) || env.DB || req.method!=='POST') return result(404);
  if (!await verifyServiceRequestToken(req.headers.get('x-dinqor-service-token'),'core',env)) return result(401);
  const path=new URL(req.url).pathname;
  if (path==='/internal/agent/model-config') return result(200,{managed:true,candidates:[]});
  if (path!=='/internal/agent/auth/resolve') return result(404);
  const claims=await verifyAccessToken((await req.json()).accessToken,env.JWT_SECRET);
  return result(200,{userId:claims?.sub==='41' && claims.ver===1 ? 41 : null});
}};
