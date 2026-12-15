"""Bounded supervisor-only output spool. No code, input files, stdout or preview images."""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from pathlib import Path

TTL = 15 * 60
MAX_BYTES = 256 * 1024 * 1024
MAX_ENTRY = 36 * 1024 * 1024
MAX_COUNT = 64
_KEY = re.compile(r"[0-9a-f]{64}")


class ResultSpool:
    def __init__(self, directory: str):
        self.root = Path(directory)
        self.lock = threading.Lock()  # one supervisor per private volume

    def _sweep(self):
        cutoff = time.time() - TTL
        sizes = []
        for path in self.root.iterdir():
            if not (_KEY.fullmatch(path.name) or path.name.startswith('.writing-')):
                continue
            stat = path.stat()
            if stat.st_mtime <= cutoff or path.name.startswith('.writing-'):
                path.unlink()
            else:
                sizes.append(stat.st_size)
        return sizes

    def sweep(self):
        with self.lock:
            self._sweep()

    def store(self, key: str, result: dict) -> bool:
        if not _KEY.fullmatch(key) or result.get('exitCode') != 0 or result.get('timedOut') or not result.get('outputFiles'):
            return False
        payload = json.dumps(dict(exitCode=0, timedOut=False, durationMs=result.get('durationMs', 0),
            stdout='', stderr='', mountedInputs=[], inspectImages=[], outputFiles=result['outputFiles']),
            ensure_ascii=False, separators=(',', ':')).encode()
        if len(payload) > MAX_ENTRY:
            return False
        with self.lock:
            sizes = self._sweep()
            target = self.root / key
            if target.exists() or len(sizes) >= MAX_COUNT or sum(sizes) + len(payload) > MAX_BYTES:
                return False
            tmp = tempfile.NamedTemporaryFile(dir=self.root, prefix='.writing-', delete=False)
            try:
                with tmp:
                    tmp.write(payload)
                    tmp.flush()
                    os.fsync(tmp.fileno())
                os.replace(tmp.name, target)
                return True
            finally:
                Path(tmp.name).unlink(missing_ok=True)

    def read(self, key: str) -> bytes | None:
        if not _KEY.fullmatch(key):
            return None
        with self.lock:
            self._sweep()
            path = self.root / key
            if not path.is_file() or path.stat().st_size > MAX_ENTRY:
                return None
            return path.read_bytes()
