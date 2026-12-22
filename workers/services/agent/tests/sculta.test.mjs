import test from "node:test";
import assert from "node:assert/strict";
import {createModelTool} from "../.test-build/services/sculta.js";
import {exportModel} from "../.test-build/controllers/sculta.js";
import {AgentToolRouter} from "../.test-build/services/agent-tool-router.js";
const binding={fetch:async req=>{assert.equal(new URL(req.url).pathname,"/glb");return new Response("glTF");}};
test("model request routes to Sculta and persists editable geometry",async()=>{
  const tool=createModelTool(binding);
  const router=new AgentToolRouter([tool.definition()],"用3D建模做一个底座");
  assert.ok(router.visible().some(t=>t.name==="generate_3d_model"));
  const parts=[{shape:"box",size:[90,50,10],at:[0,0,5]}];
  const {data}=await tool.execute({conversationId:7,runVersion:2,invocationId:"a"},{name:"base",parts});
  assert.deepEqual(JSON.parse(data.artifact.files[0].content).parts,parts);
  await assert.rejects(createModelTool({fetch:async()=>new Response(null,{status:422})}).execute({},{}));
});
test("export requires login, enforces limits and restricts formats",async()=>{
  const request=body=>new Request("https://test/api/agent/models/export",{method:"POST",body});
  const owner=async()=>1;
  assert.equal((await exportModel(request("{}"),binding,async()=>new Response(null,{status:401}))).status,401);
  assert.equal((await exportModel(request("x".repeat(17000)),binding,owner)).status,413);
  assert.equal((await exportModel(request('{"format":"js"}'),binding,owner)).status,400);
  assert.equal(await (await exportModel(request('{"format":"glb","model":{}}'),binding,owner)).text(),"glTF");
});
import {scultaBinding} from "../.test-build/mappers/sculta-mapper.js";
test("remote Sculta pins destination, rejects redirects and strips upstream headers",async()=>{
  const config={SCULTA_SERVICE_URL:"https://model.example",SCULTA_SERVICE_TOKEN:"test"};
  const redirect=scultaBinding(config,async()=>Response.redirect("https://other.example/"));
  await assert.rejects(redirect.fetch(new Request("https://sculta.internal/glb")), /unavailable/);
  assert.equal(scultaBinding({...config,SCULTA_SERVICE_TOKEN:""}),undefined);
  const remote=scultaBinding(config,async(url,options)=>{
    assert.equal(url,"https://model.example/v1/glb");
    assert.equal(options.redirect,"manual");
    assert.equal(options.headers["x-dinqor-service-token"],"test");
    return new Response("glTF",{headers:{"content-type":"model/gltf-binary","set-cookie":"test"}});
  });
  const result=await remote.fetch(new Request("https://sculta.internal/glb",{method:"POST",body:"{}"}));
  assert.equal(result.headers.has("set-cookie"),false);
  assert.equal(await result.text(),"glTF");
  await assert.rejects(remote.fetch(new Request("https://sculta.internal/other")));
});
