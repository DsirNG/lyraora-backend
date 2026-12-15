import base64
import hashlib
import tempfile
import unittest
from unittest.mock import Mock
from store import Store, StorageError
# Source-tree tests use the same module as the opt-in transfer image.
import sys
from pathlib import Path
shared = Path(__file__).resolve().parents[1] / 'code-sandbox'
if (shared / 'sandbox_transfer.py').is_file():
    sys.path.insert(0, str(shared))
from sandbox_exchange import transfer, exchange


class TransferTest(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as root:
            adapter = Mock()
            data = b'PK\x03\x04archive'
            adapter.head.return_value = {'size':len(data),'sha256':hashlib.sha256(data).hexdigest()}
            storage = Store(root+'/db',base64.b64encode(b'x'*32).decode(),adapter)
            storage.init()
            storage.save_space('test',{'name':'Test','region':'cn-beijing','bucket':'test-bucket',
                'endpoint':'https://oss-cn-beijing.aliyuncs.com','download_endpoint':'https://oss-cn-beijing.aliyuncs.com',
                'credentials':{'accessKeyId':'test-id','accessKeySecret':'test-secret'}},'1')
            storage.seed_rules('test')
            from enable_sandbox_zip import apply
            with storage.db() as db:
                apply(db)
            key = 'a'*64
            receipt = exchange.publish(root,('output',42,key,0),data)
            req = dict(operation='import',owner=42,key=key,index=0,transfer=receipt,name='pages.zip')
            with self.assertRaises(StorageError): transfer(storage,dict(req,owner=43),root,root)
            row = transfer(storage,req,root,root)
            self.assertEqual(transfer(storage,req,root,root)['id'],row['id'])
            adapter.put.assert_called_once()
            args = dict(operation='stage',owner=42,key=key,index=0,fileId=row['id'])
            with self.assertRaises(StorageError): transfer(storage,dict(args,owner=43),root,root)
            adapter.read_object.assert_not_called()
            adapter.read_object.return_value = (data, 'application/zip')
            item = transfer(storage,args,root,root)
            self.assertEqual(exchange.receive(root, ('input',42,key,0),item['transfer']),data)
            media='42/2026/12/asset.png'
            storage.business_object=Mock(return_value=('id',dict(row,content_type='image/png')))
            args.update(mediaKey=media,index=1)
            with self.assertRaises(StorageError): transfer(storage,dict(args,owner=43),root,root)
            storage.business_object.assert_not_called()
            adapter.read_object.return_value=(b'x'*len(data),'image/png')
            with self.assertRaises(StorageError): transfer(storage,args,root,root)
            adapter.read_object.return_value=(data,'image/png')
            self.assertEqual(transfer(storage,args,root,root)['transfer']['sha256'],row['sha256'])
