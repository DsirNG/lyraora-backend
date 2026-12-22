import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import numpy as np
import trimesh

import lyraform


class ReviewTest(unittest.TestCase):
    def test_review_then_export_same_scene(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {
            "SANDBOX_INSPECT_DIR": folder, "SANDBOX_OUTPUT_DIR": folder,
        }):
            def front(y, s):
                return np.stack([y * 1200, 120 + s * 100, y * 300], -1)
            mesh = lyraform.loft([[0, 0, 0, .04, .03], [.18, 0, 0, .02, .02]],
                                  front, back=front, side=front, resolution=(64, 64))
            scene = trimesh.Scene(mesh)
            revision = lyraform.review(scene, focus=(0, .15, 0, .06))
            path = Path(folder) / "model.lyraform.zip"
            self.assertFalse(path.exists())
            for name in ("angles.jpg", "detail.jpg"):
                self.assertTrue((Path(folder) / name).stat().st_size > 1000)
            lyraform.review(scene, approved=revision)
            with ZipFile(path) as bundle:
                self.assertEqual(bundle.read("model.glb")[:4], b"glTF")
                self.assertEqual(bundle.read("preview.jpg")[:2], b"\xff\xd8")
            scene.apply_scale(1.2)
            with self.assertRaisesRegex(ValueError, "changed"):
                lyraform.review(scene, approved=revision)
