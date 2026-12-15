"""Bounded, storage-independent LibreOffice conversion with a disposable content-addressed cache."""
import hashlib
import io
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import threading
import time
import zipfile

MAX_INPUT = 20 * 1024 * 1024
MAX_PDF = 20 * 1024 * 1024
CACHE_LIMIT = 1024 * 1024 * 1024
CACHE_TTL = 7 * 24 * 60 * 60
CONVERSION_TIMEOUT = 60


class ConversionError(Exception):
    pass


class ConverterBusy(Exception):
    pass


def validate(data: bytes, extension: str):
    if not 0 < len(data) <= MAX_INPUT:
        raise ConversionError("Invalid document size")
    if extension == "doc":
        if not data.startswith(bytes.fromhex("d0cf11e0a1b11ae1")):
            raise ConversionError("Invalid DOC")
    elif extension == "docx":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                infos = archive.infolist()
                if len(infos) > 10000 or sum(item.file_size for item in infos) > 100 * 1024 * 1024:
                    raise ConversionError("Expanded document too large")
                if "word/document.xml" not in archive.namelist() or "[Content_Types].xml" not in archive.namelist():
                    raise ConversionError("Invalid DOCX")
                if any(item.flag_bits & 1 for item in infos):
                    raise ConversionError("Encrypted document")
        except (zipfile.BadZipFile, OSError) as error:
            raise ConversionError("Invalid DOCX") from error
    else:
        raise ConversionError("Unsupported document")


class Converter:
    def __init__(self, cache_dir=None, executable=None):
        self.cache = Path(cache_dir or os.environ.get("DOCUMENT_CACHE_DIR", "/cache"))
        self.cache.mkdir(parents=True, exist_ok=True)
        self.executable = executable or os.environ.get("LIBREOFFICE_BIN", "soffice")
        # Change this value whenever the engine, font files or conversion options change.
        self.version = os.environ.get("DOCUMENT_CACHE_VERSION", "libreoffice-pdf-v1")
        self.lock = threading.Lock()

    def _cached(self, target):
        try:
            if time.time() - target.stat().st_mtime > CACHE_TTL:
                return None
            if not 5 < target.stat().st_size <= MAX_PDF:
                return None
            data = target.read_bytes()
            return data if data.startswith(b"%PDF-") else None
        except FileNotFoundError:
            return None

    def _prune(self, reserve=0):
        now = time.time()
        # Interrupted atomic writes are disposable; avoid accumulating them after restarts.
        for staging in self.cache.glob("*.tmp"):
            if now - staging.stat().st_mtime > CONVERSION_TIMEOUT * 2:
                staging.unlink(missing_ok=True)
        files = sorted(self.cache.glob("*.pdf"), key=lambda path: path.stat().st_mtime)
        total = sum(path.stat().st_size for path in files)
        for path in files:
            stat = path.stat()
            if now - stat.st_mtime > CACHE_TTL or total + reserve > CACHE_LIMIT:
                path.unlink()
                total -= stat.st_size

    def convert(self, data: bytes, extension: str):
        validate(data, extension)
        digest = hashlib.sha256(self.version.encode() + b"\0" + extension.encode() + b"\0" + data).hexdigest()
        target = self.cache / (digest + ".pdf")
        # One process / one conversion. Recheck under the lock to coalesce identical concurrent requests.
        if not self.lock.acquire(timeout=2):
            raise ConverterBusy()
        try:
            self._prune()
            cached = self._cached(target)
            if cached is not None:
                return cached, True
            with tempfile.TemporaryDirectory(prefix="word-pdf-") as folder:
                root = Path(folder)
                original = root / ("document." + extension)
                original.write_bytes(data)
                pdf = self._run(original, root)
                self._prune(len(pdf))
                staging = self.cache / (digest + ".tmp")
                try:
                    staging.write_bytes(pdf)
                    staging.replace(target)
                finally:
                    staging.unlink(missing_ok=True)
                return pdf, False
        finally:
            self.lock.release()

    def _run(self, original: Path, root: Path):
        profile = root / "profile"
        # A unique profile prevents LibreOffice from attaching to another user/process.
        command = [self.executable, "-env:UserInstallation=" + profile.as_uri(), "--headless", "--nologo",
                   "--nodefault", "--norestore", "--nofirststartwizard", "--convert-to", "pdf:writer_pdf_Export",
                   "--outdir", str(root), str(original)]
        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   start_new_session=os.name != "nt")
        try:
            process.wait(timeout=CONVERSION_TIMEOUT)
        except subprocess.TimeoutExpired as error:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True, check=False)
            else:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise ConversionError("Conversion timed out") from error
        output = root / "document.pdf"
        if process.returncode != 0 or not output.exists() or not 5 < output.stat().st_size <= MAX_PDF:
            raise ConversionError("Document could not be converted")
        pdf = output.read_bytes()
        if not pdf.startswith(b"%PDF-"):
            raise ConversionError("Invalid PDF output")
        return pdf
