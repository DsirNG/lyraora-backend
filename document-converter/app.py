"""Private service endpoint: accepts bytes only, never fetches document URLs."""
import asyncio
import hmac
import os
import json
import shutil
import subprocess
import time
import urllib.parse
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from audio_processor import (
    ALLOWED_AUDIO_FORMATS,
    AudioProcessingError,
    AudioUnavailableError,
    MAX_AUDIO_INPUT,
    resolve_ffmpeg,
    transcode_to_mp3,
    transcribe_music_bytes,
)
from converter import Converter, ConversionError, ConverterBusy, MAX_INPUT

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
converter = None
busy = asyncio.Semaphore(1)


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
    token = os.environ.get("DOCUMENT_CONVERTER_TOKEN", "")
    if token and hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
        return {"status": "ok", "hostMetrics": _collect_host_metrics()}
    return {"status": "ok"}


def authorize(request):
    token = os.environ.get("DOCUMENT_CONVERTER_TOKEN", "")
    if not token or not hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
        raise HTTPException(401, "Unauthorized")


@app.get("/v1/info")
def info(request: Request):
    authorize(request)
    try:
        version = subprocess.run([os.environ.get('LIBREOFFICE_BIN', 'soffice'), '--version'],
                                 capture_output=True, timeout=5, check=True).stdout.decode().strip()
    except (OSError, subprocess.SubprocessError):
        raise HTTPException(503, 'Document service unavailable') from None
    capabilities = ['generate_docx', 'generate_pdf', 'word_to_pdf']
    try:
        resolve_ffmpeg()
        capabilities.extend(['transcode_audio', 'transcribe_music'])
    except AudioUnavailableError:
        pass
    return {'status': 'ok', 'version': version[:160], 'capabilities': capabilities}


def _float_header(request: Request, name: str, default: float, low: float, high: float) -> float:
    raw = request.headers.get(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
    except ValueError:
        raise HTTPException(400, f"Invalid {name}") from None
    if not (low <= val <= high):
        raise HTTPException(400, f"{name} out of range")
    return val


@app.post("/v1/audio/transcode")
@app.post("/v1/audio/transcribe-music")
async def audio_endpoint(request: Request):
    authorize(request)
    transcribing = request.url.path == "/v1/audio/transcribe-music"
    extension = request.headers.get("x-audio-format", "").strip().lower().lstrip(".")
    if extension not in ALLOWED_AUDIO_FORMATS:
        raise HTTPException(400, "Unsupported audio format")
    declared = request.headers.get("content-length")
    if declared and (not declared.isdigit() or int(declared) > MAX_AUDIO_INPUT):
        raise HTTPException(413, "Audio too large")
    start_sec = _float_header(request, "x-start-sec", 0.0, 0.0, 1800.0) if transcribing else 0.0
    max_dur = _float_header(request, "x-max-duration-sec", 90.0 if transcribing else 300.0, 2.0, 600.0)
    instrument = request.headers.get("x-instrument", "violin").strip().lower()[:24] or "violin"
    raw_title = request.headers.get("x-audio-title", "")[:240]
    title = urllib.parse.unquote(raw_title)[:80] if raw_title else ""
    if busy.locked():
        raise HTTPException(429, "Converter busy", headers={"Retry-After": "3"})
    async with busy:
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_AUDIO_INPUT:
                raise HTTPException(413, "Audio too large")
        if not body:
            raise HTTPException(400, "Empty audio payload")
        try:
            if transcribing:
                task = asyncio.create_task(asyncio.to_thread(
                    transcribe_music_bytes, bytes(body), extension, instrument, start_sec, min(max_dur, 180.0), title,
                ))
            else:
                task = asyncio.create_task(asyncio.to_thread(
                    transcode_to_mp3, bytes(body), extension, max_dur,
                ))
            try:
                result = await asyncio.shield(task)
            except asyncio.CancelledError:
                await task
                raise
            headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
            if transcribing:
                return JSONResponse(result, headers=headers)
            mp3_bytes, duration_ms = result
            return Response(mp3_bytes, media_type="audio/mpeg", headers={
                **headers,
                "X-Audio-Duration-Ms": str(duration_ms),
            })
        except AudioProcessingError as exc:
            raise HTTPException(422, str(exc)) from None
        except AudioUnavailableError:
            raise HTTPException(503, "Audio processor unavailable") from None


@app.post("/v1/generate")
@app.post("/v1/convert")
async def convert(request: Request):
    authorize(request)
    generating = request.url.path == '/v1/generate'
    if busy.locked():
        raise HTTPException(429, "Converter busy", headers={"Retry-After": "3"})
    extension = request.headers.get("x-document-format", "")
    if not generating and extension not in ("doc", "docx"):
        raise HTTPException(400, "Unsupported document")
    limit = 1024 * 1024 if generating else MAX_INPUT
    declared = request.headers.get("content-length")
    if declared and (not declared.isdigit() or int(declared) > limit):
        raise HTTPException(413, "Document too large")
    # Keep the slot until the thread finishes, even if the caller disconnects.
    async with busy:
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > limit:
                raise HTTPException(413, "Document too large")
        global converter
        try:
            if converter is None:
                converter = Converter()
            if generating:
                from generator import generate
                try:
                    payload = json.loads(body)
                except (ValueError, UnicodeError):
                    raise HTTPException(400, 'Invalid document request') from None
                task = asyncio.create_task(asyncio.to_thread(generate, converter, payload))
            else:
                task = asyncio.create_task(asyncio.to_thread(converter.convert, bytes(body), extension))
            try:
                result = await asyncio.shield(task)
            except asyncio.CancelledError:
                await task
                raise
            output, media_type, cached = result if generating else (result[0], 'application/pdf', result[1])
            return Response(output, media_type=media_type, headers={
                "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
                "X-Conversion-Cache": "hit" if cached else "miss",
            })
        except ConverterBusy:
            raise HTTPException(429, "Converter busy", headers={"Retry-After": "3"}) from None
        except ConversionError:
            raise HTTPException(422, "Document could not be converted") from None
        except OSError:
            raise HTTPException(503, "Converter unavailable") from None
