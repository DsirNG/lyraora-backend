"""Standalone smoke in a disposable container, with synthetic images and no external calls."""
import base64
import hashlib
import io
import json
import os
import secrets
import time
import urllib.request
import zipfile
from PIL import Image

URL = 'http://127.0.0.1:8080'
KEY = secrets.token_hex(32)
DIRECT = os.getenv('SMOKE_DIRECT') == '1'
if DIRECT:
    import sandbox_transfer as exchange


def send(body, read=False):
    headers = {'Authorization':'Bearer '+os.environ['CODE_SANDBOX_TOKEN'], 'Content-Type':'application/json',
               'X-Sandbox-Result-Key':KEY}
    if DIRECT:
        headers['X-Sandbox-Transfer-Owner']='42'
    if read:
        headers['X-Sandbox-Result-Mode']='read'
    request=urllib.request.Request(URL+'/v1/sandbox/execute',json.dumps(body).encode(),headers)
    if DIRECT:
        assert len(request.data)<8192
    with urllib.request.urlopen(request,timeout=65) as response:
        if read:
            assert response.headers.get('X-Sandbox-Result-Key')==KEY
        data=json.load(response)
        assert data['exitCode']==0 and not data.get('timedOut'),data.get('stderr','')[-300:]
        assert len(data['outputFiles'])==1
        if DIRECT:
            assert 'contentBase64' not in data['outputFiles'][0] and len(json.dumps(data))<8192
            return exchange.receive('/exchange/out', ('output',42,KEY,0),data['outputFiles'][0]['transfer'])
        return base64.b64decode(data['outputFiles'][0]['contentBase64'],validate=True)


SCRIPT='''import os, io, zipfile
from pathlib import Path
from PIL import Image,ImageDraw,ImageFont
font=ImageFont.truetype(os.environ['SANDBOX_FONT_SERIF'],42)
with zipfile.ZipFile(Path(os.environ['SANDBOX_OUTPUT_DIR'])/'pages.zip','w') as archive:
    for i,path in enumerate(sorted(Path(os.environ['SANDBOX_INPUT_DIR']).glob('*.png')),1):
        with Image.open(path) as img:
            ImageDraw.Draw(img).text((15,15),'第%02d幅  排字验收'%i,fill='black',font=font)
            buf=io.BytesIO()
            img.save(buf,format='PNG',compress_level=1)
            archive.writestr('%02d.png'%i,buf.getvalue())
'''


def smoke():
    for _ in range(25):
        try:
            if urllib.request.urlopen(URL+'/health',timeout=1).status==200: break
        except OSError: time.sleep(.4)
    inputs=[]
    size=0
    for i in range(1,10):
        image=Image.new('RGB',(720,1000),'white')
        image.paste(Image.frombytes('RGB',(720,900),os.urandom(720*900*3)),(0,100))
        buf=io.BytesIO(); image.save(buf,format='PNG',compress_level=0)
        size+=buf.tell()
        inputs.append({'name':f'{i:02d}.png','contentBase64':base64.b64encode(buf.getvalue()).decode()})
    assert 19_089_053 <= size <= 25*1024**2
    wire=inputs
    if DIRECT:
        wire=[dict(name=item['name'],transfer=exchange.publish('/exchange/in',('input',42,KEY,i),
            base64.b64decode(item['contentBase64']))) for i,item in enumerate(inputs)]
        try:
            send({'code':'raise Exception()', 'inputs':[wire[1]]})
        except urllib.error.HTTPError as err:
            assert err.code==409
        else:
            raise AssertionError('wrong index accepted')
    isolation="assert not os.access('/exchange/in',os.R_OK) and not os.access('/exchange/out',os.R_OK)" if DIRECT else ''
    raw=send({'code':SCRIPT.replace('from pathlib import Path',isolation+'\nfrom pathlib import Path'),'inputs':wire,'timeoutSec':35})
    cached=send({},True)
    assert raw==cached
    with zipfile.ZipFile(io.BytesIO(cached)) as archive:
        assert archive.testzip() is None and len(archive.namelist())==9
        for i,source in enumerate(inputs,1):
            original=Image.open(io.BytesIO(base64.b64decode(source['contentBase64'])))
            delivered=Image.open(io.BytesIO(archive.read(f'{i:02d}.png')))
            assert delivered.size==original.size
            assert delivered.crop((0,0,720,100)).getextrema()[0][0]<30
            assert delivered.crop((0,100,720,1000)).tobytes()==original.crop((0,100,720,1000)).tobytes()
    print(json.dumps({'direct':DIRECT,'inputBytes':size,'zipBytes':len(raw),'sha256':hashlib.sha256(raw).hexdigest(),
                      'cachedBytesIdentical':True,'pagesChecked':9,'unchangedOutsideCaption':True}))


if __name__=='__main__':
    smoke()
