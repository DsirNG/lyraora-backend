import json
import os
import urllib.request
import urllib.error
import secrets
import time

url='http://127.0.0.1:8080/v1/sandbox/execute'
key=secrets.token_hex(32)
def send(data, mode='', auth=True, result_key=key):
    headers={'Content-Type':'application/json','X-Sandbox-Result-Key':result_key}
    if auth: headers['Authorization']='Bearer '+os.environ['CODE_SANDBOX_TOKEN']
    if mode: headers['X-Sandbox-Result-Mode']=mode
    try:
        with urllib.request.urlopen(urllib.request.Request(url,json.dumps(data).encode(),headers),timeout=12) as r:
            if mode: assert r.headers['X-Sandbox-Result-Key']==result_key
            return r.status,json.load(r)
    except urllib.error.HTTPError as e: return e.code,{}

for i in range(25):
    try:
        if urllib.request.urlopen('http://127.0.0.1:8080/health',timeout=1).status==200:break
    except OSError: time.sleep(.4)
assert send({},'read',False)[0]==401
assert send({},'read')[0]==404
code="import os, pathlib; print('not retained'); pathlib.Path(os.environ['SANDBOX_OUTPUT_DIR'],'example.txt').write_text('verified')"
status,result=send({'code':code,'inputs':[]})
assert status==200 and result['exitCode']==0 and len(result['outputFiles'])==1,(status,result.get('exitCode'))
status,stored=send({},'read')
assert status==200 and result['outputFiles']==stored['outputFiles'] and not stored['stdout']
assert send({},'read',result_key=secrets.token_hex(32))[0]==404
print('HTTP spool verified: unauthenticated 401, missing 404, execution 200, exact saved file, no stdout, wrong scope 404')
