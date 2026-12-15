import json
import os
import tempfile
import time
import unittest
from unittest.mock import patch

from result_spool import ResultSpool, TTL


class SpoolTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cache = ResultSpool(tmp.name)
        self.key = 'a' * 64
        self.result = {'exitCode':0, 'stdout':'private', 'mountedInputs':['source.png'],
                       'inspectImages':[{'name':'preview'}], 'outputFiles':[{'name':'成品.zip','contentBase64':'YWJj'}]}

    def test_private_bounded_lifetime_and_restart(self):
        self.assertTrue(self.cache.store(self.key,self.result))
        restored = ResultSpool(str(self.cache.root)).read(self.key)
        self.assertEqual(json.loads(restored)['outputFiles'], self.result['outputFiles'])
        for value in [b'private',b'preview',b'source.png']:
            self.assertNotIn(value,restored)
        self.assertFalse(self.cache.store(self.key,self.result))
        self.assertIsNone(self.cache.read('b'*64))
        old=time.time()-TTL-1
        os.utime(self.cache.root/self.key,(old,old))
        self.assertIsNone(self.cache.read(self.key))
        self.assertFalse(list(self.cache.root.iterdir()))

    def test_limits_and_incomplete_work(self):
        for key in ('','../other','z'*64):
            self.assertFalse(self.cache.store(key,self.result))
        for change in ({'exitCode':1},{'timedOut':True},{'outputFiles':[]}):
            self.assertFalse(self.cache.store(self.key,dict(self.result,**change)))
        with patch('result_spool.MAX_BYTES',1):
            self.assertFalse(self.cache.store(self.key,self.result))
        with patch('result_spool.os.replace',side_effect=OSError):
            with self.assertRaises(OSError):
                self.cache.store(self.key,self.result)
        self.assertFalse(list(self.cache.root.iterdir()))
