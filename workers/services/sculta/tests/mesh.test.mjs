import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
const run = (parts, format="glb") => worker.fetch(new Request("https://internal/v1/"+format,{method:"POST",headers:{"x-dinqor-service-token":"test"},body:JSON.stringify({parts})}),{INTERNAL_SERVICE_TOKEN:"test"});
test("reject missing configuration or incorrect caller",async()=>{
  const req=new Request("https://internal/v1/glb",{method:"POST"});
  assert.equal((await worker.fetch(req,{})).status,403);
  assert.equal((await worker.fetch(req,{INTERNAL_SERVICE_TOKEN:"test"})).status,403);
});
const box = {shape:"box",size:[80,60,6],at:[0,0,3]};
test("millimetres and booleans survive GLB and STL export",async()=>{
  const parts = [box,{op:"cut",shape:"cyl",size:[5,12],at:[0,0,3]}];
  const glb=await (await run(parts)).arrayBuffer();
  const info=JSON.parse(new TextDecoder().decode(glb.slice(20,20+new DataView(glb).getUint32(12,true))));
  assert.deepEqual(info.accessors[0].max,[0.04,0.006,0.03]);
  const stl=new DataView(await (await run(parts,"stl")).arrayBuffer());
  assert.ok(stl.getUint32(80,true)>12);
  assert.equal(Math.abs(stl.getFloat32(96,true)),40);
});
test("stand, sphere and cone",async()=>{
  for(const p of [{shape:"box",size:[60,6,60],rot:[15,0,0],at:[0,10,30]},{shape:"sphere",size:[10]},{shape:"cone",size:[15,5,20]}]){
    assert.equal((await run([box,p])).status,200);
  }
});
test("reject empty, excessive, negative and nonnumeric input",async()=>{
  for(const parts of [[],Array(21).fill(box),[{...box,size:[-1,2,3]}],[{...box,at:["1)",0,0]}],[{...box,op:"cut"}],[{...box,shape:"array"}]]){
    assert.equal((await run(parts)).status,422);
  }
});
