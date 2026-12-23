import os
import secrets
import unittest
from unittest.mock import patch
from server import app


class MovieTest(unittest.TestCase):
    def test_protected_endpoint(self):
        client=app.test_client()
        token=secrets.token_hex()
        with patch.dict(os.environ,STORYBOOK_SERVICE_TOKEN=token):
            self.assertEqual(client.post("/v1/movie",json={}).status_code,403)
            headers={"x-dinqor-service-token":token}
            self.assertEqual(client.post("/v1/movie",headers=headers,json={}).status_code,422)
            with patch("server.render",lambda _,out:out.write_bytes(b"video")):
                result=client.post("/v1/movie",headers=headers,json={})
                self.assertEqual(result.data,b"video")
                self.assertEqual(result.content_type,"video/mp4")
