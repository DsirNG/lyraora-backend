import os
import tempfile
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import app as service
from converter import Converter, MAX_INPUT
from test_converter import document


class HttpTests(unittest.TestCase):
    def test_auth_bounds_and_conversion(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, DOCUMENT_CONVERTER_TOKEN="test-token"):
            service.converter = Converter(folder)
            with TestClient(service.app) as client, patch.object(service.converter, "_run", return_value=b"%PDF-1.7 example"):
                self.assertEqual(client.post("/v1/convert", content=document()).status_code, 401)
                headers = {"Authorization": "Bearer test-token", "X-Document-Format": "docx"}
                self.assertEqual(client.post("/v1/convert", headers=headers, content=b"bad").status_code, 422)
                self.assertEqual(client.post("/v1/convert", headers={**headers, "Content-Length": str(MAX_INPUT+1)}, content=b"a").status_code, 413)
                for expected in ["miss", "hit"]:
                    response = client.post("/v1/convert", headers=headers, content=document())
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.content, b"%PDF-1.7 example")
                    self.assertEqual(response.headers["x-conversion-cache"], expected)
                    self.assertEqual(response.headers["cache-control"], "private, no-store")
            service.converter = None


if __name__ == "__main__":
    unittest.main()
