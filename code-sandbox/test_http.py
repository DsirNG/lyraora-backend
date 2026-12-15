import base64
import os
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import app as service
from sandbox_runner import SandboxRunner


class SandboxHttpTests(unittest.TestCase):
    def test_auth_info_and_execute_endpoints(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, CODE_SANDBOX_TOKEN="sandbox-secret"):
            service.runner = SandboxRunner(base_dir=folder, require_setpriv=False)
            with TestClient(service.app) as client:
                self.assertEqual(client.get("/health").status_code, 200)
                self.assertEqual(client.get("/v1/sandbox/info").status_code, 401)
                self.assertEqual(client.post("/v1/sandbox/execute", json={"code": "print(1)"}).status_code, 401)

                headers = {"Authorization": "Bearer sandbox-secret"}
                info_res = client.get("/v1/sandbox/info", headers=headers)
                self.assertEqual(info_res.status_code, 200)
                self.assertEqual(info_res.json()["status"], "ok")

                exec_res = client.post(
                    "/v1/sandbox/execute",
                    headers=headers,
                    json={
                        "code": (
                            "import os, pathlib\n"
                            "p = pathlib.Path(os.environ['SANDBOX_INPUT_DIR']) / 'a.txt'\n"
                            "out = pathlib.Path(os.environ['SANDBOX_OUTPUT_DIR']) / 'b.txt'\n"
                            "out.write_text(p.read_text(encoding='utf-8').upper(), encoding='utf-8')\n"
                            "print('done')\n"
                        ),
                        "inputs": [
                            {
                                "name": "a.txt",
                                "contentBase64": base64.b64encode(b"hello dinqor").decode("ascii"),
                            }
                        ],
                        "timeoutSec": 10,
                    },
                )
                self.assertEqual(exec_res.status_code, 200)
                body = exec_res.json()
                self.assertEqual(body["exitCode"], 0)
                self.assertEqual(body["stdout"].strip(), "done")
                self.assertEqual(len(body["outputFiles"]), 1)
                self.assertEqual(
                    base64.b64decode(body["outputFiles"][0]["contentBase64"]),
                    b"HELLO DINQOR",
                )
            service.runner = None


if __name__ == "__main__":
    unittest.main()
