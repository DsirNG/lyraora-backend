"""Isolated Python code execution runner for untrusted agent scripts."""
from __future__ import annotations

import base64
import io
import zipfile
import errno
import logging
import mimetypes
import os
import pathlib
import platform
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from typing import Any
from sandbox_workspace import WorkspaceCache

MAX_CODE_CHARS = 100_000
MAX_INPUT_FILES = 10
MAX_INPUT_FILE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_INPUT_BYTES = 25 * 1024 * 1024
MAX_OUTPUT_FILES = 8
MAX_OUTPUT_FILE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_OUTPUT_BYTES = 25 * 1024 * 1024
MAX_INSPECT_IMAGES = 4
MAX_INSPECT_IMAGE_BYTES = 1024 * 1024
MAX_INSPECT_DIMENSION = 1600
MAX_STDIO_CHARS = 32_000
DEFAULT_TIMEOUT_SEC = 25.0
MIN_TIMEOUT_SEC = 1.0
MAX_TIMEOUT_SEC = 60.0

INSPECT_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
ALLOWED_OUTPUT_EXTENSIONS = {
    ".pdf", ".docx", ".xlsx", ".pptx", ".odt",
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg",
    ".txt", ".md", ".csv", ".tsv", ".json", ".html", ".xml",
    ".abc", ".musicxml", ".py", ".js", ".ts", ".sql", ".zip",
}

CONTENT_TYPES = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".json": "application/json",
    ".html": "text/html",
    ".xml": "application/xml",
    ".abc": "text/vnd.abc",
    ".musicxml": "application/vnd.recordare.musicxml+xml",
    ".zip": "application/zip",
}

SERIF_FONT_CANDIDATES = (
    "/app/fonts/serif-cjk.ttf",
    "/usr/share/fonts/truetype/arphic/uming.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
    "C:/Windows/Fonts/simsun.ttc",
)

SANS_FONT_CANDIDATES = (
    "/app/fonts/sans-cjk.ttf",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "C:/Windows/Fonts/msyh.ttc",
)

CHILD_BOOTSTRAP = """\
import os
import runpy
import sys

os.umask(0o022)
if os.name == "posix":
    import resource
    cpu_sec = max(2, int(float(os.environ.get("SANDBOX_RLIMIT_CPU", "30"))) + 2)
    fsize = 64 * 1024 * 1024
    mem_bytes = 1024 * 1024 * 1024
    for limit_name, soft, hard in (
        ("RLIMIT_CPU", cpu_sec, cpu_sec),
        ("RLIMIT_FSIZE", fsize, fsize),
        ("RLIMIT_NOFILE", 256, 256),
        ("RLIMIT_NPROC", 48, 48),
        ("RLIMIT_AS", mem_bytes, mem_bytes),
    ):
        limit = getattr(resource, limit_name, None)
        if limit is not None:
            try:
                resource.setrlimit(limit, (soft, hard))
            except (ValueError, OSError):
                pass

script_path = sys.argv[1]
sys.path.insert(0, os.path.dirname(script_path))
runpy.run_path(script_path, run_name="__main__")
"""


class SandboxValidationError(Exception):
    """Client payload violated sandbox input bounds."""


class SandboxStorageFullError(Exception):
    pass


class SandboxUnavailableError(Exception):
    """Sandbox isolation runtime is misconfigured or unavailable."""


@dataclass(frozen=True)
class SandboxInputFile:
    name: str
    data: bytes


def detect_font(candidates: tuple[str, ...]) -> str:
    for candidate in candidates:
        if os.path.isfile(candidate):
            return candidate
    return ""


def sanitize_filename(raw_name: str, fallback: str = "file") -> str:
    cleaned = raw_name.replace("\\", "/").split("/")[-1].strip()
    cleaned = "".join(ch for ch in cleaned if ord(ch) >= 32 and ch not in '<>:"/\\|?*')
    if not cleaned or cleaned in {".", ".."}:
        return fallback
    if len(cleaned) > 120:
        stem, dot, ext = cleaned.rpartition(".")
        cleaned = f"{stem[:95]}.{ext[:20]}" if dot else cleaned[:120]
    return cleaned


def guess_content_type(filename: str) -> str:
    ext = pathlib.Path(filename).suffix.lower()
    if ext in CONTENT_TYPES:
        return CONTENT_TYPES[ext]
    guessed, _ = mimetypes.guess_type(filename)
    return guessed or "application/octet-stream"


def _normalize_inspect_image(path: pathlib.Path) -> tuple[bytes, str, int | None, int | None]:
    raw = path.read_bytes()
    ext = path.suffix.lower()
    content_type = CONTENT_TYPES.get(ext, "image/png")
    try:
        from PIL import Image
        import io

        with Image.open(io.BytesIO(raw)) as img:
            width, height = img.size
            needs_resize = max(width, height) > MAX_INSPECT_DIMENSION
            needs_reencode = len(raw) > MAX_INSPECT_IMAGE_BYTES
            if not needs_resize and not needs_reencode:
                return raw, content_type, width, height
            working = img.copy()
            if needs_resize:
                working.thumbnail((MAX_INSPECT_DIMENSION, MAX_INSPECT_DIMENSION), Image.Resampling.LANCZOS)
            width, height = working.size
            buf = io.BytesIO()
            working.save(buf, format="PNG", optimize=True)
            png_bytes = buf.getvalue()
            if len(png_bytes) <= MAX_INSPECT_IMAGE_BYTES:
                return png_bytes, "image/png", width, height
            rgb_img = working.convert("RGB")
            buf = io.BytesIO()
            rgb_img.save(buf, format="JPEG", quality=85, optimize=True)
            return buf.getvalue()[:MAX_INSPECT_IMAGE_BYTES], "image/jpeg", width, height
    except Exception:
        if len(raw) > MAX_INSPECT_IMAGE_BYTES:
            raise SandboxValidationError(f"Inspect image {path.name} exceeds size limit")
        return raw, content_type, None, None


def _read_and_optimize_output(path: pathlib.Path, ext: str) -> bytes | None:
    raw_size = path.stat().st_size
    # Allow up to 64MB raw PDF before font subsetting (un-subsetted CJK TTC embeds ~24MB).
    hard_ceiling = 64 * 1024 * 1024 if ext == ".pdf" else MAX_OUTPUT_FILE_BYTES
    if raw_size <= 0 or raw_size > hard_ceiling:
        return None
    data = path.read_bytes()
    if ext == ".pdf" and len(data) > 64 * 1024:
        try:
            import fitz

            with fitz.open(stream=data, filetype="pdf") as doc:
                doc.subset_fonts()
                optimized = doc.tobytes(garbage=3, deflate=True)
            if 0 < len(optimized) < len(data):
                data = optimized
        except Exception:
            pass
    if len(data) <= 0 or len(data) > MAX_OUTPUT_FILE_BYTES:
        return None
    return data


def _collect_directory_files(folder: pathlib.Path) -> list[pathlib.Path]:
    if not folder.exists() or folder.is_symlink():
        return []
    collected: list[pathlib.Path] = []
    for entry in sorted(folder.iterdir(), key=lambda p: p.name):
        # Reject symlinks strictly so scripts cannot link outside the sandbox directory.
        if entry.is_symlink() or not entry.is_file():
            continue
        try:
            resolved = entry.resolve(strict=True)
            resolved.relative_to(folder.resolve(strict=True))
        except (OSError, ValueError):
            continue
        collected.append(entry)
    return collected


class SandboxRunner:
    """Executes bounded Python scripts inside ephemeral per-slot directories."""

    def __init__(self, base_dir: str | None = None, require_setpriv: bool | None = None):
        if base_dir is None:
            root = pathlib.Path(tempfile.gettempdir()) / "dinqor-sandbox-runs"
        else:
            root = pathlib.Path(base_dir)
        root.mkdir(parents=True, exist_ok=True)
        if os.name == "posix":
            # 0711 lets unprivileged UIDs traverse into their unguessable run token
            # directory without listing any sibling runs under root.
            os.chmod(root, 0o711)
        self.root = root
        self.workspaces = WorkspaceCache()
        self.require_setpriv = (
            os.environ.get("SANDBOX_REQUIRE_SETPRIV") == "1"
            if require_setpriv is None
            else require_setpriv
        )
        self.setpriv_bin = shutil.which("setpriv") if os.name == "posix" else None
        self.font_serif = detect_font(SERIF_FONT_CANDIDATES)
        self.font_sans = detect_font(SANS_FONT_CANDIDATES)

    def runtime_info(self) -> dict[str, Any]:
        packages: list[str] = []
        for module_name, label in (
            ("fitz", "pymupdf"),
            ("PIL", "pillow"),
            ("docx", "python-docx"),
            ("openpyxl", "openpyxl"),
            ("matplotlib", "matplotlib"),
            ("reportlab", "reportlab"),
            ("numpy", "numpy"),
            ("scipy", "scipy"),
            ("trimesh", "trimesh"),
            ("lyraform", "lyraform"),
        ):
            try:
                __import__(module_name)
                packages.append(label)
            except Exception:
                pass
        return {
            "status": "ok",
            "python": platform.python_version(),
            "isolation": "setpriv-uid" if self.setpriv_bin else ("posix" if os.name == "posix" else "local-dev"),
            "packages": packages,
            "fonts": {
                "serif": bool(self.font_serif),
                "sans": bool(self.font_sans),
            },
        }

    def _build_command(self, slot_id: int, python_args: list[str]) -> list[str]:
        if os.name == "posix" and self.setpriv_bin and (self.require_setpriv or os.geteuid() in (0, 1000)):
            uid = 60000 + max(1, int(slot_id))
            return [
                self.setpriv_bin,
                f"--reuid={uid}",
                f"--regid={uid}",
                "--clear-groups",
                "--inh-caps=-all",
                "--ambient-caps=-all",
                "--bounding-set=-all",
                "--no-new-privs",
                "--",
                sys.executable,
                "-I",
                *python_args,
            ]
        if self.require_setpriv:
            raise SandboxUnavailableError("setpriv privilege drop is required but unavailable")
        return [sys.executable, "-I", *python_args]

    def _cleanup_run_dir(self, slot_id: int, run_dir: pathlib.Path) -> None:
        if not run_dir.exists():
            return
        # Only the controller can change these fixed children of the 0755 run root.
        # Keep them read-only until the script has exited, then allow owner deletion.
        if os.name == "posix":
            for name in ("input", "runner"):
                try:
                    fd = os.open(run_dir / name, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
                    try:
                        os.fchmod(fd, 0o700)
                    finally:
                        os.close(fd)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    logging.warning("sandbox.cleanup_mode slot=%s errno=%s", slot_id, exc.errno)
        if os.name == "posix" and self.setpriv_bin:
            try:
                cmd = self._build_command(
                    slot_id,
                    ["-c", "import shutil, sys; shutil.rmtree(sys.argv[1], ignore_errors=True)", str(run_dir)],
                )
                subprocess.run(cmd, capture_output=True, timeout=5, check=False)
            except Exception as exc:
                logging.warning("sandbox.cleanup_helper slot=%s error=%s", slot_id, type(exc).__name__)
        try:
            shutil.rmtree(run_dir)
        except FileNotFoundError:
            pass
        except OSError as exc:
            logging.error("sandbox.cleanup_failed slot=%s errno=%s", slot_id, exc.errno)
        if run_dir.exists():
            logging.error("sandbox.cleanup_residue slot=%s", slot_id)

    def execute(
        self,
        code: str,
        inputs: list[SandboxInputFile] | None = None,
        timeout_sec: float = DEFAULT_TIMEOUT_SEC,
        slot_id: int = 1,
        workspace_key: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(code, str) or not code.strip():
            raise SandboxValidationError("Code cannot be empty")
        if len(code) > MAX_CODE_CHARS:
            raise SandboxValidationError("Code exceeds maximum length")
        effective_timeout = min(MAX_TIMEOUT_SEC, max(MIN_TIMEOUT_SEC, float(timeout_sec or DEFAULT_TIMEOUT_SEC)))
        files = inputs or []
        if len(files) > MAX_INPUT_FILES:
            raise SandboxValidationError("Too many input files")
        total_in = 0
        for item in files:
            if len(item.data) > MAX_INPUT_FILE_BYTES:
                raise SandboxValidationError(f"Input file {item.name} exceeds 20MB limit")
            total_in += len(item.data)
            if total_in > MAX_TOTAL_INPUT_BYTES:
                raise SandboxValidationError("Total input files exceed 25MB limit")

        if shutil.disk_usage(self.root).free < total_in + MAX_TOTAL_OUTPUT_BYTES + 1024 * 1024:
            logging.warning("sandbox.insufficient_space slot=%s input_bytes=%s", slot_id, total_in)
            raise SandboxStorageFullError()
        token = secrets.token_hex(16)
        run_dir = self.root / f"run-{slot_id}-{token}"
        input_dir = run_dir / "input"
        work_dir = run_dir / "work"
        output_dir = run_dir / "output"
        inspect_dir = run_dir / "inspect"
        tmp_dir = run_dir / "tmp"
        mpl_dir = run_dir / "mpl"
        runner_dir = run_dir / "runner"

        started = time.perf_counter()
        try:
            for folder in (run_dir, input_dir, work_dir, output_dir, inspect_dir, tmp_dir, mpl_dir, runner_dir):
                folder.mkdir(parents=True, exist_ok=True)

            used_names: set[str] = set()
            mounted_inputs: list[str] = []
            for idx, item in enumerate(files):
                safe_name = sanitize_filename(item.name, f"attachment_{idx + 1}")
                if safe_name in used_names:
                    stem, dot, ext = safe_name.rpartition(".")
                    safe_name = f"{stem}_{idx + 1}.{ext}" if dot else f"{safe_name}_{idx + 1}"
                used_names.add(safe_name)
                dest = input_dir / safe_name
                dest.write_bytes(item.data)
                if os.name == "posix":
                    os.chmod(dest, 0o444)
                mounted_inputs.append(safe_name)

            # Isolated Python (-I) sees only the runner directory and installed dependencies.
            helper = runner_dir / "lyraform.py"
            shutil.copyfile(pathlib.Path(__file__).with_name("lyraform.py"), helper)
            if self.require_setpriv:
                os.chmod(helper, 0o444)
            bootstrap_path = runner_dir / "_bootstrap.py"
            script_path = runner_dir / "user_script.py"
            bootstrap_path.write_text(CHILD_BOOTSTRAP, encoding="utf-8")
            script_path.write_text(code, encoding="utf-8")

            if os.name == "posix":
                os.chmod(run_dir, 0o755)
                os.chmod(input_dir, 0o555)
                os.chmod(runner_dir, 0o555)
                os.chmod(bootstrap_path, 0o444)
                os.chmod(script_path, 0o444)
                for writable in (work_dir, output_dir, inspect_dir, tmp_dir, mpl_dir):
                    os.chmod(writable, 0o777)

            child_env = {
                "PATH": "/usr/local/bin:/usr/bin:/bin" if os.name == "posix" else os.environ.get("PATH", ""),
                "HOME": str(tmp_dir),
                "TMPDIR": str(tmp_dir),
                "TEMP": str(tmp_dir),
                "TMP": str(tmp_dir),
                "MPLBACKEND": "Agg",
                "MPLCONFIGDIR": str(mpl_dir),
                "OPENBLAS_NUM_THREADS": "1",
                "OMP_NUM_THREADS": "1",
                "MKL_NUM_THREADS": "1",
                "PYTHONIOENCODING": "utf-8",
                "PYTHONDONTWRITEBYTECODE": "1",
                "SANDBOX_RLIMIT_CPU": str(int(effective_timeout) + 2),
                "SANDBOX_WORK_DIR": str(work_dir),
                "SANDBOX_INPUT_DIR": str(input_dir),
                "SANDBOX_OUTPUT_DIR": str(output_dir),
                "SANDBOX_INSPECT_DIR": str(inspect_dir),
                "SANDBOX_FONT_SERIF": self.font_serif,
                "SANDBOX_FONT_SANS": self.font_sans,
            }
            if workspace_key:
                workspace = run_dir / "workspace"
                revision = self.workspaces.restore(workspace_key, workspace)
                child_env["SANDBOX_WORKSPACE_DIR"] = str(workspace)
            if os.name == "nt":
                for win_key in ("SYSTEMROOT", "WINDIR", "USERPROFILE"):
                    if os.environ.get(win_key):
                        child_env[win_key] = os.environ[win_key]

            command = self._build_command(slot_id, [str(bootstrap_path), str(script_path)])
            popen_kwargs: dict[str, Any] = {
                "cwd": str(work_dir),
                "env": child_env,
                "stdin": subprocess.DEVNULL,
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
            }
            if os.name == "posix":
                popen_kwargs["start_new_session"] = True
            else:
                popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)

            timed_out = False
            proc = subprocess.Popen(command, **popen_kwargs)
            try:
                stdout_bytes, stderr_bytes = proc.communicate(timeout=effective_timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                self._kill_process_tree(proc)
                stdout_bytes, stderr_bytes = proc.communicate()

            duration_ms = int((time.perf_counter() - started) * 1000)
            stdout_text = stdout_bytes.decode("utf-8", errors="replace")[:MAX_STDIO_CHARS]
            stderr_text = stderr_bytes.decode("utf-8", errors="replace")[:MAX_STDIO_CHARS]
            if workspace_key and not timed_out and proc.returncode >= 0:
                # Preserve drafts even on a Python exception, without turning them into delivery receipts.
                if not self.workspaces.save(workspace_key, workspace, revision):
                    stderr_text = ("Workspace not saved (limits, invalid file or concurrent change).\n" + stderr_text)[:MAX_STDIO_CHARS]

            inspect_images: list[dict[str, Any]] = []
            for img_path in _collect_directory_files(inspect_dir):
                if len(inspect_images) >= MAX_INSPECT_IMAGES:
                    break
                if img_path.suffix.lower() not in INSPECT_IMAGE_EXTENSIONS:
                    continue
                img_bytes, img_mime, width, height = _normalize_inspect_image(img_path)
                entry: dict[str, Any] = {
                    "name": sanitize_filename(img_path.name, "inspect.png"),
                    "contentType": img_mime,
                    "size": len(img_bytes),
                    "contentBase64": base64.b64encode(img_bytes).decode("ascii"),
                }
                if width is not None and height is not None:
                    entry["width"] = width
                    entry["height"] = height
                inspect_images.append(entry)

            output_files: list[dict[str, Any]] = []
            total_out = 0
            for out_path in _collect_directory_files(output_dir):
                if len(output_files) >= MAX_OUTPUT_FILES:
                    break
                ext = out_path.suffix.lower()
                if ext != ".glb" and ext not in ALLOWED_OUTPUT_EXTENSIONS:
                    continue
                data = _read_and_optimize_output(out_path, ext)
                if data is None:
                    continue
                filename = out_path.name
                if ext == ".glb":
                    # Transport standalone binary models using the existing owned ZIP attachment path.
                    if len(data) < 20 or data[:8] != b"glTF\x02\x00\x00\x00" or int.from_bytes(data[8:12], "little") != len(data):
                        stderr_text += "\nInvalid GLB header or length."
                        continue
                    buffer = io.BytesIO()
                    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED, compresslevel=2) as archive:
                        archive.writestr("model.glb", data)
                    data = buffer.getvalue()
                    if len(data) > MAX_OUTPUT_FILE_BYTES:
                        stderr_text += "\nModel package exceeds output size limit."
                        continue
                    filename = out_path.stem[:70] + ".lyraform.zip"
                    ext = ".zip"
                if total_out + len(data) > MAX_TOTAL_OUTPUT_BYTES:
                    break
                total_out += len(data)
                output_files.append({
                    "name": sanitize_filename(filename, f"output{ext}"),
                    "contentType": guess_content_type(filename),
                    "size": len(data),
                    "contentBase64": base64.b64encode(data).decode("ascii"),
                })

            return {
                "exitCode": -1 if timed_out else (proc.returncode if proc.returncode is not None else -1),
                "timedOut": timed_out,
                "durationMs": duration_ms,
                "mountedInputs": mounted_inputs,
                "stdout": stdout_text,
                "stderr": stderr_text,
                "inspectImages": inspect_images,
                "outputFiles": output_files,
            }
        except OSError as exc:
            if exc.errno != errno.ENOSPC:
                raise
            logging.error("sandbox.storage_full slot=%s", slot_id)
            raise SandboxStorageFullError() from exc
        finally:
            self._cleanup_run_dir(slot_id, run_dir)

    @staticmethod
    def _kill_process_tree(proc: subprocess.Popen[bytes]) -> None:
        if os.name == "posix":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
                return
            except OSError:
                pass
        try:
            proc.kill()
        except OSError:
            pass
