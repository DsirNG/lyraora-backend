"""Private Python sandbox service: executes bounded scripts on owner-checked bytes only."""
from __future__ import annotations

import asyncio
import base64
import binascii
import hmac
import json
import os
import shutil
import time
from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from result_spool import ResultSpool

from sandbox_runner import (
    DEFAULT_TIMEOUT_SEC,
    MAX_CODE_CHARS,
    MAX_INPUT_FILE_BYTES,
    MAX_INPUT_FILES,
    MAX_TOTAL_INPUT_BYTES,
    SandboxInputFile,
    SandboxRunner,
    SandboxStorageFullError,
    SandboxUnavailableError,
    SandboxValidationError,
)

MAX_REQUEST_BYTES = 36 * 1024 * 1024

# Capture service token at import/startup and scrub it from os.environ so child
# diagnostics or accidental env reads never observe the credential in memory maps.
_BOOT_TOKEN = os.environ.pop("CODE_SANDBOX_TOKEN", "")
_MAX_CONCURRENCY = max(1, min(4, int(os.environ.get("SANDBOX_MAX_CONCURRENCY", "2") or "2")))

_SPOOL_DIR = os.environ.pop("SANDBOX_RESULT_DIR", "")
spool = ResultSpool(_SPOOL_DIR) if _SPOOL_DIR else None


_TRANSFER = os.environ.pop("SANDBOX_TRANSFER_ENABLED", "") == "1"
if _TRANSFER:
    import sandbox_transfer as exchange


def _export(result, owner, key):
    # Spool still holds the original result, so recovery never requires rerunning code.
    if owner and result.get("exitCode") == 0 and not result.get("timedOut"):
        for index, file in enumerate(result.get("outputFiles", [])):
            if not file["name"].lower().endswith(".zip"):
                continue
            try:
                receipt = exchange.publish("/exchange/out", ("output", owner, key, index),
                                           base64.b64decode(file["contentBase64"], validate=True))
            except (OSError, ValueError, BufferError):
                print("sandbox.transfer.inline_fallback", flush=True)
                continue
            file["transfer"] = receipt
            del file["contentBase64"]
    return result


async def _clean_spool():
    while runner:
        try:
            runner.workspaces.sweep()
            if _TRANSFER:
                await asyncio.to_thread(exchange.sweep, "/exchange/out")
            if spool:
                await asyncio.to_thread(spool.sweep)
        except OSError:
            print("sandbox.spool.cleanup_failed", flush=True)
        await asyncio.sleep(60)


runner: SandboxRunner | None = None
_slot_queue: asyncio.Queue[int] | None = None


def _ensure_slots() -> asyncio.Queue[int]:
    global _slot_queue
    if _slot_queue is None:
        queue: asyncio.Queue[int] = asyncio.Queue()
        for slot in range(1, _MAX_CONCURRENCY + 1):
            queue.put_nowait(slot)
        _slot_queue = queue
    return _slot_queue


def _resolve_token() -> str:
    # Support unittest patch.dict(os.environ, CODE_SANDBOX_TOKEN=...) while keeping production scrubbed.
    return os.environ.get("CODE_SANDBOX_TOKEN") or _BOOT_TOKEN


def authorize(request: Request) -> None:
    token = _resolve_token()
    header = request.headers.get("authorization", "")
    if not token or not hmac.compare_digest(header, f"Bearer {token}"):
        raise HTTPException(401, "Unauthorized")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global runner
    if runner is None:
        runner = SandboxRunner()
    _ensure_slots()
    cleaner = asyncio.create_task(_clean_spool())
    try:
        yield
    finally:
        cleaner.cancel()
        await asyncio.gather(cleaner, return_exceptions=True)


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


def _read_proc_cpu_times():
    try:
        with open("/proc/stat", "r", encoding="utf-8") as fh:
            parts = fh.readline().split()
        if parts and parts[0] == "cpu" and len(parts) >= 5:
            nums = [int(x) for x in parts[1:]]
            idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
            return sum(nums), idle
    except OSError:
        pass
    return None


def _collect_host_metrics():
    cores = os.cpu_count() or 1
    load1m = None
    try:
        load1m = round(os.getloadavg()[0], 2)
    except (AttributeError, OSError):
        pass
    cpu_percent = None
    first = _read_proc_cpu_times()
    if first is not None:
        time.sleep(0.06)
        second = _read_proc_cpu_times()
        if second is not None and second[0] > first[0]:
            total_delta = second[0] - first[0]
            idle_delta = second[1] - first[1]
            cpu_percent = round(max(0.0, min(100.0, (1.0 - idle_delta / total_delta) * 100.0)), 1)
    if cpu_percent is None and load1m is not None:
        cpu_percent = round(max(0.0, min(100.0, (load1m / cores) * 100.0)), 1)

    mem_total_mb = mem_used_mb = mem_percent = None
    try:
        meminfo = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                key, _, rest = line.partition(":")
                if rest:
                    meminfo[key.strip()] = int(rest.strip().split()[0])
        total_kb = meminfo.get("MemTotal")
        avail_kb = meminfo.get("MemAvailable", meminfo.get("MemFree"))
        if total_kb and avail_kb is not None:
            used_kb = max(0, total_kb - avail_kb)
            mem_total_mb = round(total_kb / 1024)
            mem_used_mb = round(used_kb / 1024)
            mem_percent = round((used_kb / total_kb) * 100.0, 1)
    except (OSError, ValueError):
        pass

    disk_total_gb = disk_used_gb = disk_percent = None
    try:
        usage = shutil.disk_usage("/")
        if usage.total > 0:
            disk_total_gb = round(usage.total / (1024 ** 3), 1)
            disk_used_gb = round(usage.used / (1024 ** 3), 1)
            disk_percent = round((usage.used / usage.total) * 100.0, 1)
    except OSError:
        pass

    return {
        "cpuPercent": cpu_percent,
        "cpuCores": cores,
        "load1m": load1m,
        "memoryUsedMb": mem_used_mb,
        "memoryTotalMb": mem_total_mb,
        "memoryPercent": mem_percent,
        "diskUsedGb": disk_used_gb,
        "diskTotalGb": disk_total_gb,
        "diskPercent": disk_percent,
    }


@app.get("/health")
def health(request: Request):
    token = _resolve_token()
    if token and hmac.compare_digest(request.headers.get("authorization", ""), f"Bearer {token}"):
        return {"status": "ok", "hostMetrics": _collect_host_metrics()}
    return {"status": "ok"}


@app.get("/v1/sandbox/info")
@app.get("/v1/info")
def info(request: Request):
    authorize(request)
    global runner
    if runner is None:
        runner = SandboxRunner()
    return JSONResponse(
        runner.runtime_info(),
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@app.post("/v1/sandbox/execute")
@app.post("/v1/execute")
async def execute(request: Request):
    authorize(request)
    declared = request.headers.get("content-length")
    if declared and (not declared.isdigit() or int(declared) > MAX_REQUEST_BYTES):
        raise HTTPException(413, "Payload too large")

    key = request.headers.get("x-sandbox-result-key", "")
    workspace = request.headers.get("x-sandbox-workspace")
    if workspace is not None and (len(workspace) != 64 or any(c not in "0123456789abcdef" for c in workspace)):
        raise HTTPException(400, "Invalid workspace scope")
    owner = None
    if "x-sandbox-transfer-owner" in request.headers:
        value = request.headers["x-sandbox-transfer-owner"]
        if not _TRANSFER or not spool:
            raise HTTPException(503, "Transfer unavailable")
        if not exchange.HEX.fullmatch(key) or not value.isascii() or not value.isdigit() or not 1 <= len(value) <= 16 or int(value) < 1:
            raise HTTPException(400, "Invalid transfer scope")
        owner = int(value)
    if request.headers.get("x-sandbox-result-mode") == "read":
        # Reads are separately authorized, never evaluate code, and return no-store data.
        if not spool or declared not in (None, "0", "2"):
            raise HTTPException(404, "Result unavailable")
        try:
            cached = await asyncio.to_thread(spool.read, key)
        except OSError:
            cached = None
        if not cached:
            raise HTTPException(404, "Result unavailable")
        if owner:
            return JSONResponse(await asyncio.to_thread(lambda: _export(json.loads(cached), owner, key)),
                headers={"Cache-Control":"private, no-store", "X-Sandbox-Result-Key":key})
        return Response(cached, media_type="application/json", headers={"Cache-Control":"private, no-store",
            "X-Content-Type-Options":"nosniff", "X-Sandbox-Result-Key":key})
    slots = _ensure_slots()
    try:
        slot_id = slots.get_nowait()
    except asyncio.QueueEmpty:
        raise HTTPException(429, "Sandbox busy", headers={"Retry-After": "3"}) from None

    try:
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_REQUEST_BYTES:
                raise HTTPException(413, "Payload too large")
        if not body:
            raise HTTPException(400, "Empty request payload")
        try:
            payload = json.loads(body)
        except (ValueError, UnicodeError):
            raise HTTPException(400, "Invalid JSON payload") from None
        if not isinstance(payload, dict):
            raise HTTPException(400, "Invalid request object")

        code = payload.get("code")
        if not isinstance(code, str) or not code.strip():
            raise HTTPException(400, "Missing code")
        if len(code) > MAX_CODE_CHARS:
            raise HTTPException(413, "Code too large")

        raw_timeout = payload.get("timeoutSec", DEFAULT_TIMEOUT_SEC)
        if not isinstance(raw_timeout, (int, float)) or isinstance(raw_timeout, bool):
            raise HTTPException(400, "Invalid timeoutSec")

        raw_inputs = payload.get("inputs", [])
        if not isinstance(raw_inputs, list) or len(raw_inputs) > MAX_INPUT_FILES:
            raise HTTPException(400, "Invalid inputs list")

        parsed_inputs: list[SandboxInputFile] = []
        remaining = MAX_TOTAL_INPUT_BYTES
        for index, entry in enumerate(raw_inputs):
            if not isinstance(entry, dict):
                raise HTTPException(400, "Invalid input entry")
            name = entry.get("name")
            b64 = entry.get("contentBase64")
            if not isinstance(name, str) or not name.strip():
                raise HTTPException(400, "Invalid input name")
            if "transfer" in entry:
                receipt = entry["transfer"]
                if not owner or "contentBase64" in entry or not isinstance(receipt, dict):
                    raise HTTPException(400, "Invalid transfer input")
                if type(receipt.get("size")) is not int or receipt["size"] > remaining:
                    raise HTTPException(413, "Input transfer too large")
                try:
                    raw_bytes = await asyncio.to_thread(exchange.receive, "/exchange/in",
                        ("input", owner, key, index), receipt)
                except (OSError, ValueError, KeyError, TypeError):
                    raise HTTPException(409, "Input transfer unavailable") from None
            else:
                if not isinstance(b64, str):
                    raise HTTPException(400, "Invalid input file fields")
                try:
                    raw_bytes = base64.b64decode(b64, validate=True)
                except (ValueError, binascii.Error):
                    raise HTTPException(400, "Invalid base64 input file") from None
            remaining -= len(raw_bytes)
            if len(raw_bytes) > MAX_INPUT_FILE_BYTES or remaining < 0:
                raise HTTPException(413, "Input file too large")
            parsed_inputs.append(SandboxInputFile(name=name, data=raw_bytes))

        global runner
        if runner is None:
            runner = SandboxRunner()

        del body, payload, raw_inputs
        def run_and_spool():
            options = {"workspace_key": workspace} if workspace else {}
            outcome = runner.execute(code, parsed_inputs, float(raw_timeout), slot_id, **options)
            if key and spool:
                try:
                    if not spool.store(key, outcome) and outcome.get("outputFiles"):
                        print("sandbox.spool.skipped", flush=True)
                except OSError:
                    print("sandbox.spool.write_failed", flush=True)
            return _export(outcome, owner, key)

        task = asyncio.create_task(asyncio.to_thread(run_and_spool))
        try:
            result = await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise

        return JSONResponse(
            result,
            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
        )
    except SandboxValidationError as exc:
        raise HTTPException(422, str(exc)) from None
    except SandboxStorageFullError:
        raise HTTPException(507, "Sandbox temporary storage full") from None
    except SandboxUnavailableError:
        raise HTTPException(503, "Sandbox isolation unavailable") from None
    finally:
        slots.put_nowait(slot_id)
