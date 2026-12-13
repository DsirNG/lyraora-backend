import os
import tempfile
import unittest
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from sandbox_transfer import publish, receive, sweep


class TestTransfer(unittest.TestCase):
    def test_scope_and_expiry(self):
        with tempfile.TemporaryDirectory() as root:
            scope = ('input', 1, 'a'*64, 0)
            item = publish(root, scope, b'abc')
            for other in [('output', 1, 'a'*64, 0), ('input', 2, 'a'*64, 0),
                          ('input', 1, '../', 0), ('input', 1, 'a'*64, 1)]:
                with self.assertRaises(ValueError):
                    receive(root, other, item)
            path = Path(root) / item['id']
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
            os.utime(path, (1, 1))
            with self.assertRaises(ValueError):
                receive(root, scope, item)
            sweep(root)
            self.assertFalse(path.exists())

    def test_atomic(self):
        with tempfile.TemporaryDirectory() as root, ThreadPoolExecutor(4) as pool:
            scope = ('output', 1, 'a'*64, 0)
            items = list(pool.map(lambda _: publish(root, scope, b'abc'), range(12)))
            self.assertEqual(items, [items[0]]*12)
            with self.assertRaises(ValueError):
                publish(root, scope, b'def')
            with self.assertRaises(BufferError):
                publish(root, (*scope[:3], 1), b'd', capacity=3)
            self.assertEqual(receive(root, scope, items[0]), b'abc')
            path = Path(root) / items[0]['id']
            path.unlink()
            path.symlink_to('.lock')
            with self.assertRaises(OSError):
                receive(root, scope, items[0])
