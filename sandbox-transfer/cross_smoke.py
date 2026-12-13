"""Disposable two-image exercise. No provider network, production secrets or DB."""
import base64
import hashlib
import io
import json
import os
import sys
import zipfile
from pathlib import Path

phase = sys.argv[1]
if phase == 'execute':
    import urllib.request
    import time
    from spool_gallery_smoke import SCRIPT, URL
    job=json.load(sys.stdin)
    headers={'Authorization':'Bearer '+os.environ['CODE_SANDBOX_TOKEN'], 'Content-Type':'application/json',
             'X-Sandbox-Result-Key':job['key'], 'X-Sandbox-Transfer-Owner':'42'}
    for _ in range(50):
        try:
            with urllib.request.urlopen(URL+'/health',timeout=1) as r:
                if r.status == 200: break
        except OSError: time.sleep(.2)
    def send(read):
        code="import os\nassert not os.access('/exchange/in',os.R_OK) and not os.access('/exchange/out',os.R_OK)\n"+SCRIPT
        data=json.dumps({} if read else dict(code=code,inputs=job['inputs'],timeoutSec=35)).encode()
        assert len(data)<8192
        if read: headers['X-Sandbox-Result-Mode']='read'
        req=urllib.request.Request(URL+'/v1/sandbox/execute',data,headers)
        with urllib.request.urlopen(req,timeout=60) as response:
            raw=response.read(8193)
            assert len(raw)<8192
            result=json.loads(raw)
            assert result['exitCode']==0 and len(result['outputFiles'])==1
            return result['outputFiles'][0]['transfer']
    result=send(False)
    assert result==send(True)
    print(json.dumps(dict(transfer=result,key=job['key'])))
    sys.exit(0)

from store import Store
from enable_sandbox_zip import apply
from unittest.mock import Mock
import app, httpx, asyncio, secrets
import struct,zlib

def chunk(typ,data):
    return struct.pack('>I',len(data))+typ+data+struct.pack('>I',zlib.crc32(typ+data))

def image_bytes():
    raw=b''.join(b'\0'+(b'\xff'*2160 if y<100 else os.urandom(2160)) for y in range(1000))
    return (b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',720,1000,8,2,0,0,0))
        +chunk(b'IDAT',zlib.compress(raw,0))+chunk(b'IEND',b''))
adapter=Mock()
store=Store('/tmp/mock.db',base64.b64encode(b'x'*32).decode(),adapter)
store.init()
store.save_space('test',{'name':'Test','region':'cn-beijing','bucket':'test-bucket',
    'endpoint':'https://oss-cn-beijing.aliyuncs.com','download_endpoint':'https://oss-cn-beijing.aliyuncs.com',
    'credentials':{'accessKeyId':'test-id','accessKeySecret':'test-secret'}},'1')
store.seed_rules('test')
with store.db() as db: apply(db)
app.store=lambda:store
os.environ['STORAGE_SERVICE_TOKEN']=secrets.token_hex(32)
async def run():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.app),base_url='http://test') as client:
        async def call(req):
            r=await client.post('/v1/files/sandbox-transfer',json=req,headers={'authorization':'Bearer '+os.environ['STORAGE_SERVICE_TOKEN']})
            assert r.status_code==200,r.status_code
            return r.json()['data']
        if phase=='stage':
            key=secrets.token_hex(32)
            inputs=[]
            for i in range(9):
                data=image_bytes()
                media=f'42/2026/12/{i}.png'
                request_key,_=store.business_object('agent.image',media)
                adapter.head.return_value={'size':len(data),'sha256':hashlib.sha256(data).hexdigest()}
                store.upload('42','agent.image',request_key,f'{i}.png','image/png',data)
                adapter.read_object.return_value=(data,'image/png')
                staged=await call(dict(operation='stage',owner=42,key=key,index=i,mediaKey=media))
                inputs.append(dict(name=f'{i}.png',transfer=staged['transfer']))
            print(json.dumps(dict(key=key,inputs=inputs)))
        else:
            req=dict(json.load(sys.stdin),owner=42,operation='import',index=0,name='pages.zip')
            def head(*args):
                data=adapter.put.call_args.args[3]
                return {'size':len(data),'sha256':hashlib.sha256(data).hexdigest()}
            adapter.head.side_effect=head
            row=await call(req)
            assert row['id']==(await call(req))['id']
            adapter.put.assert_called_once()
            with zipfile.ZipFile(io.BytesIO(adapter.put.call_args.args[3])) as z:
                assert z.testzip() is None and len(z.namelist())==9
                for name in z.namelist():
                    assert struct.unpack('>II',z.read(name)[16:24])==(720,1000)
            print(json.dumps(dict(pages=9,bytes=row['size'],sha256=row['sha256'],uploads=1)))
asyncio.run(run())
