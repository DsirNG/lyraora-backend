/** Optional offline integration test. Needs the sandbox Python dependencies and httpx. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { turnFixture,call } from "./support/turn-fixture.js";
import { AgentCodeSandboxService } from "../src/services/agent-code-sandbox-service.js";
import { HttpCodeSandboxMapper } from "../src/mappers/http-code-sandbox-mapper.js";
import { inspectOffice } from "../src/services/agent-file-goal.js";

const bridge = `
import tempfile, sys, os, json, app
from fastapi.testclient import TestClient
from sandbox_runner import SandboxRunner
os.environ["CODE_SANDBOX_TOKEN"] = "test"
with tempfile.TemporaryDirectory() as folder:
    app.runner = SandboxRunner(base_dir=folder, require_setpriv=False)
    with TestClient(app.app) as client:
        for line in sys.stdin:
            request = json.loads(line)
            result = client.post("/v1/sandbox/execute", json=request["body"], headers=request["headers"])
            print(json.dumps({"status": result.status_code, "data": result.json()}),flush=True)
`;

const setup = `
from pathlib import Path
from os import environ
from openpyxl import Workbook,load_workbook
scratch = Path(environ["SANDBOX_WORKSPACE_DIR"])
out = Path(environ["SANDBOX_OUTPUT_DIR"])
`;
const first = setup + `
book = Workbook()
book.active.append(["item","price","quantity","total"])
book.active.append(["umbrella",12,30,360])
book.save(scratch / "quote.xlsx")
book.save(out / "quote.xlsx")
`;
const repair = setup + `
book = load_workbook(scratch / "quote.xlsx")
book.active["D2"] = "=B2*C2"
book.save(out / "quote.xlsx")
sheet = load_workbook(out / "quote.xlsx").active
assert sheet["D2"].value == "=B2*C2"
assert sheet["B2"].value * sheet["C2"].value == 360
print("verified")
`;

test("real Python, HTTP adapter and Worker repair a static total using the previous draft before publishing", {timeout:45000}, async t=>{
  const proc=spawn(process.env.PYTHON || "python",["-u","-c",bridge],{
    cwd:new URL("../../../../code-sandbox/",import.meta.url),stdio:["pipe","pipe","inherit"],
    env:{...process.env,CODE_SANDBOX_TOKEN:"test",SANDBOX_RESULT_DIR:"",PYTHONIOENCODING:"utf-8"},
  });
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  t.after(()=>{proc.stdin.end();});
  const http=new HttpCodeSandboxMapper("https://local.invalid","test",async (_,init)=>{
    const body=await new Response(init!.body as ReadableStream).json();
    proc.stdin.write(JSON.stringify({headers:init!.headers,body})+"\n");
    const {value,done}=await lines.next();
    assert.ok(!done);
    const {status,data}=JSON.parse(value!);
    return Response.json(data,{status});
  });
  const uploads:Uint8Array[]=[];
  const sandbox=new AgentCodeSandboxService({
    async upload(userId:number,file:any){
      assert.equal(userId,42);
      uploads.push(file.bytes);
      return {id:501,name:file.name,size:file.size,contentType:file.type,url:"https://local.invalid/quote.xlsx"};
    },
  } as any,http);
  const {runs,repo}=turnFixture(t);
  const service=runs([[call("run_python",{code:first})],"已生成报价单。",[call("run_python",{code:repair})],"已核实合计公式。"]);
  (service as any).codeSandbox=sandbox;
  const version=await service.claimTurn(42,7,"雨伞单价12元，数量30，做一份能自动算总价的报价单",[]);
  const results:any[]=[];
  const result=await service.executeTurn(42,7,version,(_,type,data:any)=>{
    if(type==="tool_result" && data.tool==="run_python")results.push(data.result);
  });
  assert.equal(result.ok,true);
  assert.equal(results.length,2);
  assert.equal(results[0].ok,false);
  assert.match(results[0].hint,/公式/);
  assert.equal(results[1].stdout.trim(),"verified");
  assert.equal(uploads.length,1);
  assert.equal((await repo.recentMessages(7)).at(-1)?.content,"已核实合计公式。");
  assert.equal((await inspectOffice("quote.xlsx",uploads[0],{formats:["xlsx"],formulas:true}))?.formulas,1);
  const word=await http.execute({code:`
from docx import Document
from pathlib import Path
from os import environ
doc=Document()
doc.add_table(rows=1, cols=1).cell(0,0).text = "editable"
doc.save(Path(environ["SANDBOX_OUTPUT_DIR"])/"table.docx")
`});
  assert.equal((await inspectOffice("table.docx",word.outputFiles[0].bytes!,{formats:["docx"],editableTable:true}))?.editableTables,1);
});
