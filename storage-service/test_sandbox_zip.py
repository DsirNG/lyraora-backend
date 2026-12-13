import base64
import hashlib
import io
import json
import tempfile
import unittest
import zipfile
from store import Store, StorageError
from enable_sandbox_zip import apply


class ZipRuleTest(unittest.TestCase):
    def test_only_attachment_rule_and_one_audit_change(self):
        class LocalAdapter:
            def put(self, space, credentials, key, data, content_type):
                self.data = data
            def head(self, *args):
                return {'size':len(self.data),'sha256':hashlib.sha256(self.data).hexdigest()}
        with tempfile.TemporaryDirectory() as tmp:
            adapter=LocalAdapter()
            store=Store(tmp+'/db',base64.b64encode(b'x'*32).decode(),adapter)
            store.init()
            store.save_space('test',{'name':'Test','region':'cn-beijing','bucket':'test-bucket',
                'endpoint':'https://oss-cn-beijing.aliyuncs.com','download_endpoint':'https://oss-cn-beijing.aliyuncs.com',
                'credentials':{'accessKeyId':'test-id','accessKeySecret':'test-secret'}},'1')
            store.seed_rules('test')
            store.save_rule('agent.attachment',{'space_id':'test','prefix':'test/{owner}', 'max_bytes':20971520,
                'extensions':['pdf','txt'],'enabled':True},'1')
            buf=io.BytesIO()
            with zipfile.ZipFile(buf,'w') as z:
                for i in range(9): z.writestr(f'page-{i}.txt',f'page {i}')
            def send(): return store.upload('42','agent.attachment','test/zip','pages.zip','application/zip',buf.getvalue())
            with self.assertRaises(StorageError) as caught: send()
            self.assertEqual(caught.exception.status,415)
            with store.db() as db:
                others=lambda: list(map(tuple,db.execute("select * from rules where purpose!='agent.attachment' order by purpose")))
                old=others()
                self.assertTrue(apply(db));self.assertFalse(apply(db))
                self.assertEqual(old,others())
                self.assertEqual(db.execute("select count(*) from audit where action='rule.add-zip'").fetchone()[0],1)
            row=send();self.assertEqual(row['status'],'ready');self.assertEqual(adapter.data,buf.getvalue())
            self.assertEqual(len(zipfile.ZipFile(io.BytesIO(adapter.data)).namelist()),9)
            with self.assertRaises(StorageError):store.file(row['id'],'43')
