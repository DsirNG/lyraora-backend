import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
import app
from sandbox_runner import SandboxRunner
from sandbox_workspace import WorkspaceCache, MAX_BYTES, TTL


class WorkspaceTests(unittest.TestCase):
    def test_authenticated_scratch_survives_failure_but_is_never_delivered_or_shared(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, CODE_SANDBOX_TOKEN="test"):
            with patch.object(app, "runner", SandboxRunner(base_dir=folder, require_setpriv=False)), TestClient(app.app) as client:
                def execute(key, script):
                    headers = {"Authorization": "Bearer test"}
                    if key:
                        headers["x-sandbox-workspace"] = key
                    return client.post("/v1/sandbox/execute", headers=headers, json={"code": script})

                init = "import os,pathlib\np=pathlib.Path(os.environ['SANDBOX_WORKSPACE_DIR'])/'draft.txt'\n"
                self.assertEqual(execute("../bad", "print(1)").status_code, 400)
                a, b = "a" * 64, "b" * 64
                first = execute(a, init + "p.write_text('draft')\nraise ValueError('revise')").json()
                self.assertEqual(first["exitCode"], 1)
                self.assertEqual(first["outputFiles"], [])
                self.assertEqual(execute(b, init + "print(p.exists())").json()["stdout"].strip(), "False")
                second = execute(a, init + "print(p.read_text(), 'a'*64 in str(os.environ))\np.unlink()").json()
                self.assertEqual(second["stdout"].strip(), "draft False")
                self.assertEqual(execute(a, init + "print(p.exists())").json()["stdout"].strip(), "False")
                no_key = execute(None, "import os\nprint('SANDBOX_WORKSPACE_DIR' in os.environ)").json()
                self.assertEqual(no_key["stdout"].strip(), "False")
                self.assertFalse(list(Path(folder).iterdir()))

    def test_snapshot_is_atomic_bounded_and_expires(self):
        with tempfile.TemporaryDirectory() as folder, patch("sandbox_workspace.time.monotonic", return_value=10) as timer:
            cache = WorkspaceCache()
            root = Path(folder)
            original = root / "one"
            cache.restore("key", original)
            (original / "draft").write_bytes(b"good")
            self.assertTrue(cache.save("key", original, None))
            self.assertFalse(cache.save("key", original, None))
            revision = cache.restore("key", root / "next")
            (original / "draft").write_bytes(b"bad")
            with (original / "other").open("wb") as stream:
                stream.truncate(MAX_BYTES + 1)
            self.assertFalse(cache.save("key", original, revision))
            cache.restore("key", root / "after")
            self.assertEqual((root / "after/draft").read_bytes(), b"good")
            timer.return_value += TTL + 1
            self.assertIsNone(cache.restore("key", root / "expired"))
            self.assertFalse(list((root / "expired").iterdir()))

    def test_hardlinked_files_are_excluded(self):
        with tempfile.TemporaryDirectory() as folder:
            cache = WorkspaceCache()
            root = Path(folder)
            drafts = root / "drafts"
            cache.restore("key", drafts)
            (root / "input").write_bytes(b"example")
            os.link(root / "input", drafts / "link")
            self.assertFalse(cache.save("key", drafts, None))
