// A disposable Pages test client for operators without local workers.dev connectivity.
// The generated script contains no credentials, only temporary endpoints and an operator hash.
export function pagesCheck({identity,client,expires,hash}) {
  for (const target of [identity,client]) {
    const parsed=new URL(target);
    if (parsed.origin!==target || parsed.protocol!=='https:' || !parsed.hostname.endsWith('.workers.dev') ||
        !parsed.hostname.includes('dinqor-gateway')) throw Error('Unexpected preview target');
  }
  if (!/^[a-f0-9]{64}$/.test(hash) || !/^\d{13}$/.test(expires)) throw Error('Invalid temporary settings');
  return `const cfg=${JSON.stringify({identity,client,expires,hash})};
  export default {async fetch(req) {
    const result=(status,data={})=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
    const remaining=Number(cfg.expires)-Date.now();
    if (remaining<=0 || remaining>900000 || req.method!=='POST' || new URL(req.url).pathname!=='/verify') return result(404);
    const value=req.headers.get('authorization')||'';
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
    if (Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')!==cfg.hash) return result(401);
    const send=(url,headers={})=>fetch(url,{method:'POST',headers,redirect:'manual',signal:AbortSignal.timeout(20000)});
    const [identity,client]=await Promise.all([send(cfg.identity+'/internal/agent/auth/resolve'),send(cfg.client+'/verify')]);
    const base={anonymousIdentity:identity.status,anonymousClient:client.status};
    if (identity.status!==401 || client.status!==401) return result(502,base);
    const response=await send(cfg.client+'/verify',{authorization:value});
    if (!response.headers.get('content-type')?.includes('application/json')) return result(502,{...base,client:response.status});
    const {active,empty,models,revoked,anonymousAgent}=await response.json();
    return result(response.status===200?200:502,{...base,active,empty,models,revoked,anonymousAgent});
  }};`;
}
