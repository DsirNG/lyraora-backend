"""Short-lived per-run drafts. Only the controller knows the key and owns the cache."""
from __future__ import annotations

import os
from pathlib import Path
import stat
from threading import Lock
import time

MAX_FILES = 16
MAX_BYTES = 8 * 1024 * 1024
TOTAL_BYTES = 32 * 1024 * 1024
MAX_RUNS = 128
TTL = 900


def _read_drafts(folder: Path) -> dict[str, bytes]:
    remaining = MAX_BYTES
    files = {}
    with os.scandir(folder) as entries:
        for entry in entries:
            if len(files) >= MAX_FILES or not entry.is_file(follow_symlinks=False):
                raise ValueError()
            # Never follow a link, wait on a FIFO or import an alias of another file.
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
            with os.fdopen(os.open(entry.path, flags), "rb") as handle:
                meta = os.fstat(handle.fileno())
                if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1 or meta.st_size > remaining:
                    raise ValueError()
                data = handle.read(remaining + 1)
                if len(data) != meta.st_size or len(data) > remaining:
                    raise ValueError()
                files[entry.name] = data
                remaining -= len(data)
    return files


class WorkspaceCache:
    def __init__(self):
        self._lock = Lock()
        self._cache: dict[str, tuple[float, dict[str, bytes], int]] = {}

    def sweep(self):
        with self._lock:
            now = time.monotonic()
            while self._cache and self._cache[next(iter(self._cache))][0] <= now:
                del self._cache[next(iter(self._cache))]

    def restore(self, key: str, folder: Path):
        self.sweep()
        with self._lock:
            revision = self._cache.get(key)
        folder.mkdir()
        if revision:
            for name, data in revision[1].items():
                target = folder / name
                with target.open("xb") as stream:
                    stream.write(data)
                if os.name == "posix":
                    target.chmod(0o666)
        if os.name == "posix":
            folder.chmod(0o777)
        return revision

    def save(self, key: str, folder: Path, revision) -> bool:
        try:
            files = _read_drafts(folder)
        except (OSError, ValueError):
            return False
        size = sum(map(len, files.values()))
        with self._lock:
            if self._cache.get(key) is not revision:
                return False
            if not files and revision is None:
                return True
            self._cache.pop(key, None)
            self._cache[key] = (time.monotonic() + TTL, files, size)
            total = sum(item[2] for item in self._cache.values())
            while total > TOTAL_BYTES or len(self._cache) > MAX_RUNS:
                total -= self._cache.pop(next(iter(self._cache)))[2]
        return True
