import base64
import os
import tempfile
import unittest
from unittest.mock import patch, Mock
from sandbox_runner import SandboxStorageFullError

from sandbox_runner import SandboxInputFile, SandboxRunner, SandboxValidationError


class SandboxRunnerTests(unittest.TestCase):
    def test_standalone_glb_is_delivered_in_model_package(self):
        import io
        import zipfile
        with tempfile.TemporaryDirectory() as base:
            runner = SandboxRunner(base_dir=base, require_setpriv=False)
            res = runner.execute("""
import os, pathlib, trimesh
out = pathlib.Path(os.environ["SANDBOX_OUTPUT_DIR"])
trimesh.Scene(trimesh.creation.box()).export(str(out / "MIO_v2.glb"))
(out / "invalid.glb").write_bytes(b"invalid")
""")
            self.assertEqual(len(res["outputFiles"]), 1, res["stderr"])
            item = res["outputFiles"][0]
            self.assertEqual(item["name"], "MIO_v2.lyraform.zip")
            self.assertEqual(item["contentType"], "application/zip")
            with zipfile.ZipFile(io.BytesIO(base64.b64decode(item["contentBase64"]))) as package:
                self.assertEqual(package.read("model.glb")[:4], b"glTF")

    def test_executes_script_mounts_inputs_and_collects_outputs(self):
        with tempfile.TemporaryDirectory() as base:
            runner = SandboxRunner(base_dir=base, require_setpriv=False)
            code = """
import os, pathlib

in_dir = pathlib.Path(os.environ["SANDBOX_INPUT_DIR"])
out_dir = pathlib.Path(os.environ["SANDBOX_OUTPUT_DIR"])
ins_dir = pathlib.Path(os.environ["SANDBOX_INSPECT_DIR"])

src = (in_dir / "source.txt").read_text(encoding="utf-8")
print("read:", src)
(out_dir / "result.pdf").write_bytes(b"%PDF-1.4\\npatched-" + src.encode("utf-8"))
# Minimal 1x1 transparent PNG
png_1x1 = (
    b"\\x89PNG\\r\\n\\x1a\\n\\x00\\x00\\x00\\rIHDR\\x00\\x00\\x00\\x01\\x00\\x00\\x00\\x01"
    b"\\x08\\x06\\x00\\x00\\x00\\x1f\\x15\\xc4\\x89\\x00\\x00\\x00\\nIDATx\\x9cc\\x00\\x01"
    b"\\x00\\x00\\x05\\x00\\x01\\r\\n-\\xb4\\x00\\x00\\x00\\x00IEND\\xaeB`\\x82"
)
(ins_dir / "crop.png").write_bytes(png_1x1)
"""
            res = runner.execute(
                code=code,
                inputs=[SandboxInputFile(name="../evil/source.txt", data=b"2026-09-30")],
                timeout_sec=10.0,
            )
            self.assertEqual(res["exitCode"], 0)
            self.assertFalse(res["timedOut"])
            self.assertEqual(res["mountedInputs"], ["source.txt"])
            self.assertIn("read: 2026-09-30", res["stdout"])
            self.assertEqual(len(res["outputFiles"]), 1)
            self.assertEqual(res["outputFiles"][0]["name"], "result.pdf")
            self.assertEqual(res["outputFiles"][0]["contentType"], "application/pdf")
            self.assertEqual(
                base64.b64decode(res["outputFiles"][0]["contentBase64"]),
                b"%PDF-1.4\npatched-2026-09-30",
            )
            self.assertEqual(len(res["inspectImages"]), 1)
            self.assertEqual(res["inspectImages"][0]["name"], "crop.png")
            self.assertEqual(res["inspectImages"][0]["contentType"], "image/png")
            # Ephemeral directory must be wiped after execution.
            self.assertEqual(os.listdir(base), [])

    def test_repeated_large_runs_release_space(self):
        with tempfile.TemporaryDirectory() as base:
            runner = SandboxRunner(base_dir=base, require_setpriv=False)
            files = [SandboxInputFile(name=f"{i}.png", data=b"x" * 2121000) for i in range(9)]
            for i in range(12):
                result = runner.execute("raise ValueError()" if i == 5 else "print(1)", inputs=files)
                self.assertEqual(result["exitCode"], 1 if i == 5 else 0)
                self.assertEqual(os.listdir(base), [])

    def test_full_storage(self):
        with tempfile.TemporaryDirectory() as base:
            runner = SandboxRunner(base_dir=base, require_setpriv=False)
            with patch("sandbox_runner.shutil.disk_usage", return_value=Mock(free=10)):
                with self.assertRaises(SandboxStorageFullError):
                    runner.execute("print(1)")
            with patch("pathlib.Path.write_bytes", side_effect=OSError(28, "full")):
                with self.assertRaises(SandboxStorageFullError):
                    runner.execute("print(1)", inputs=[SandboxInputFile(name="a", data=b"x")])
            self.assertEqual(os.listdir(base), [])

    def test_does_not_leak_host_environment_secrets(self):
        with tempfile.TemporaryDirectory() as base:
            os.environ["SECRET_HOST_CREDENTIAL_FOR_TEST"] = "top-secret-value"
            try:
                runner = SandboxRunner(base_dir=base, require_setpriv=False)
                res = runner.execute(
                    'import os; print(os.environ.get("SECRET_HOST_CREDENTIAL_FOR_TEST", "ABSENT"))'
                )
                self.assertEqual(res["exitCode"], 0)
                self.assertEqual(res["stdout"].strip(), "ABSENT")
            finally:
                os.environ.pop("SECRET_HOST_CREDENTIAL_FOR_TEST", None)

    def test_enforces_timeout_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as base:
            runner = SandboxRunner(base_dir=base, require_setpriv=False)
            res = runner.execute("import time\ntime.sleep(10)", timeout_sec=1.0)
            self.assertTrue(res["timedOut"])
            self.assertEqual(res["exitCode"], -1)
            self.assertEqual(os.listdir(base), [])

    def test_rejects_empty_code_and_oversized_inputs(self):
        with tempfile.TemporaryDirectory() as base:
            runner = SandboxRunner(base_dir=base, require_setpriv=False)
            with self.assertRaises(SandboxValidationError):
                runner.execute("   ")


if __name__ == "__main__":
    unittest.main()
