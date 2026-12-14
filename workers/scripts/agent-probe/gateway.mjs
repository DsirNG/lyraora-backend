import {signJwtToken} from '../../packages/runtime/src/index.ts';
import {resolveDownstreamTarget} from '../../services/gateway/src/cluster-control.ts';
import {live, result, listPath} from './common.mjs';

// The operator cannot select a target, user, method or query. Only return aggregate checks.
export default {async fetch(req,env) {
  if (!live(env) || env.DB || req.method!=='POST' || new URL(req.url).pathname!=='/verify') return result(404);
  if (!env.PROBE_OPERATOR || req.headers.get('authorization')!==`Bearer ${env.PROBE_OPERATOR}`) return result(401);
  const target=await resolveDownstreamTarget('agent',env);
  if (!target.token || target.binding || target.baseUrl?.protocol!=='https:') return result(503);
  const call=async ver=>{
    const access=await signJwtToken('41',env.JWT_SECRET,{role:'USER',type:'access',ver},60);
    const response=await fetch(new URL(listPath,target.baseUrl),{
      headers:{authorization:`Bearer ${access}`,'x-dinqor-service-token':target.token},
      redirect:'manual',signal:AbortSignal.timeout(12_000),
    });
    if (response.status!==200) return {status:response.status};
    const data=await response.json();
    return {status:200,empty:data.empty===true,models:data.models===true};
  };
  const anonymousAgent=(await fetch(new URL(listPath,target.baseUrl),{
    redirect:'manual',signal:AbortSignal.timeout(5000),
  })).status;
  if (anonymousAgent!==401) return result(502,{anonymousAgent});
  const active=await call(1), revoked=await call(0);
  return result(active.status===200 && active.empty && active.models && revoked.status===401 ? 200 : 502,
    {anonymousAgent,active:active.status,empty:active.empty,models:active.models,revoked:revoked.status});
}};
