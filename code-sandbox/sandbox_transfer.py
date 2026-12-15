"""One Linux setgid directory per direction; only producer may write."""
import fcntl
import hashlib
import os
import re
import stat
import tempfile
import time
from pathlib import Path

HEX = re.compile('[0-9a-f]{64}')
TTL = 900
LIMIT = 20 * 1024 * 1024


def key(direction, owner, invocation, index):
    if (direction not in ('input', 'output') or type(owner) is not int or owner <= 0
            or type(index) is not int or not 0 <= index < 64
            or not isinstance(invocation, str) or not HEX.fullmatch(invocation)):
        raise ValueError('invalid scope')
    return hashlib.sha256(f'v1:{direction}:{owner}:{invocation}:{index}'.encode()).hexdigest()


def receive(root, scope, receipt):
    name = key(*scope)
    size = receipt['size']
    if type(size) is not int or not 0 < size <= LIMIT or receipt['id'] != name:
        raise ValueError('invalid receipt')
    fd = os.open(Path(root) / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_size != size
                or not 0 <= time.time() - info.st_mtime < TTL):
            raise ValueError('expired or incomplete')
        data = stream.read(size + 1)
        if len(data) != size or hashlib.sha256(data).hexdigest() != receipt['sha256']:
            raise ValueError('checksum mismatch')
        return data


def sweep(root):
    return publish(root, None, None)


def publish(root, scope, data, capacity=256 * 1024 * 1024):
    root = Path(root)
    with (root / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        sizes = []
        for path in root.iterdir():
            if path.name.startswith('.pending-'):
                path.unlink()
            elif HEX.fullmatch(path.name):
                info = path.lstat()
                if time.time() - info.st_mtime >= TTL:
                    path.unlink()
                else:
                    sizes.append(info.st_size)
        if scope is None and data is None:
            return
        name = key(*scope)
        if not 0 < len(data) <= LIMIT:
            raise ValueError('invalid length')
        receipt = dict(id=name, size=len(data), sha256=hashlib.sha256(data).hexdigest())
        target = root / name
        if target.exists():
            receive(root, scope, receipt)
            return receipt
        if len(sizes) >= 256 or sum(sizes) + len(data) > capacity:
            raise BufferError('transfer capacity exceeded')
        tmp = tempfile.NamedTemporaryFile(dir=root, prefix='.pending-', delete=False)
        try:
            with tmp:
                tmp.write(data)
                tmp.flush()
                os.fchmod(tmp.fileno(), 0o640)
                os.fsync(tmp.fileno())
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
        return receipt
