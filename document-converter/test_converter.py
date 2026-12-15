import io
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile
from converter import Converter, ConversionError, validate, CACHE_TTL


def document(text=b"example"):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        archive.writestr(zipfile.ZipInfo("[Content_Types].xml", (2020, 1, 1, 0, 0, 0)), b"<Types/>")
        archive.writestr(zipfile.ZipInfo("word/document.xml", (2020, 1, 1, 0, 0, 0)), text)
    return stream.getvalue()


class ConverterTests(unittest.TestCase):
    def test_invalid_documents(self):
        for data, extension in [(b"", "doc"), (b"bad", "doc"), (b"bad", "docx"), (document(), "pdf")]:
            with self.assertRaises(ConversionError):
                validate(data, extension)

    def test_cache_content_version_and_expiry(self):
        with tempfile.TemporaryDirectory() as folder:
            converter = Converter(folder)
            with patch.object(converter, "_run", return_value=b"%PDF-1.7 example") as run:
                self.assertFalse(converter.convert(document(), "docx")[1])
                self.assertTrue(converter.convert(document(), "docx")[1])
                self.assertEqual(run.call_count, 1)
                self.assertFalse(converter.convert(document(b"changed"), "docx")[1])
                converter.version = "new-fonts"
                self.assertFalse(converter.convert(document(), "docx")[1])
                for path in Path(folder).glob("*.pdf"):
                    os.utime(path, (time.time()-CACHE_TTL-1,)*2)
                self.assertFalse(converter.convert(document(), "docx")[1])

    def test_failure_is_not_cached_and_input_is_removed(self):
        with tempfile.TemporaryDirectory() as folder:
            converter = Converter(folder)
            source = []
            def fail(original, root):
                source.append(original)
                raise ConversionError("failed")
            with patch.object(converter, "_run", side_effect=fail):
                with self.assertRaises(ConversionError):
                    converter.convert(document(), "docx")
            self.assertFalse(source[0].exists())
            self.assertEqual(list(Path(folder).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
