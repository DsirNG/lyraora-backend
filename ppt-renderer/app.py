"""Service-authenticated, bounded rendering endpoint; never accepts code or remote resources."""
import asyncio
import hmac
import json
import logging
import os
import shutil
import time
from concurrent.futures import ProcessPoolExecutor

from fastapi import FastAPI, HTTPException, Request
from pydantic import ValidationError

from render import Deck, compile_deck, review_pages
from normalize_image import normalize_image

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
pool = ProcessPoolExecutor(max_workers=1)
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
    token = os.environ.get("PPT_RENDERER_TOKEN", "")
    if token and hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
        return {"status": "ok", "hostMetrics": _collect_host_metrics()}
    return {"status": "ok"}


@app.post("/v1/normalize-image")
async def normalize(request: Request):
    token = os.environ.get("PPT_RENDERER_TOKEN", "")
    if not token or not hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
        raise HTTPException(401, "Unauthorized")
    if busy.locked():
        raise HTTPException(429, "Renderer busy; retry later")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 12 * 1024 * 1024:
            raise HTTPException(413, "Image too large")
    try:
        payload = json.loads(body)
        async with busy:
            return await asyncio.get_running_loop().run_in_executor(pool, normalize_image, payload)
    except Exception:
        raise HTTPException(422, "Image could not be decoded safely") from None


@app.post("/v1/render")
async def render(request: Request):
    token = os.environ.get("PPT_RENDERER_TOKEN", "")
    if not token or not hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + token):
        raise HTTPException(401, "Unauthorized")
    if busy.locked():
        raise HTTPException(429, "Renderer busy; retry later")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 30 * 1024 * 1024:
            raise HTTPException(413, "Deck too large")
    try:
        deck = Deck.model_validate(json.loads(body))
        if any(len(bullet) > 120 for slide in deck.slides for bullet in slide.bullets):
            raise ValueError("Text block too long")
    except (ValidationError, ValueError, TypeError):
        raise HTTPException(400, "Invalid slide data") from None
    preview_mode = request.query_params.get("previews")
    if busy.locked():
        raise HTTPException(429, "Renderer busy; retry later")
    async with busy:
        try:
            if preview_mode == "review":
                return await asyncio.get_running_loop().run_in_executor(pool, review_pages, deck)
            return await asyncio.get_running_loop().run_in_executor(pool, compile_deck, deck, preview_mode != "0")
        except ValueError as error:
            detail = str(error)
            if detail.startswith(("PPT_TEXT_FIT:", "PPT_SVG_INVALID:", "PPT_ASSET_INVALID:")):
                raise HTTPException(422, detail[:350]) from None
            raise HTTPException(422, "Slide data could not be rendered") from None
        except Exception:
            logging.exception("PPT compilation failed")
            raise HTTPException(422, "Slide validation or native export failed") from None
