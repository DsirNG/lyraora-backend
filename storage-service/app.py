"""Private HTTP transport. Only the Agent proxy can authenticate administrators."""
import asyncio
import io
from PIL import Image, ImageOps
import hmac
import json
import os
import re
import shutil
import time
from contextlib import asynccontextmanager
from functools import lru_cache

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from starlette.exceptions import HTTPException
from fastapi.exceptions import RequestValidationError
from store import Store, StorageError, legacy_entries, size_limit

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
slots = asyncio.Semaphore(4)
url_slots = asyncio.Semaphore(16)
large_slots = asyncio.Semaphore(1)


def slot_wait_seconds():
    try:
        return max(0.0, float(os.environ.get('STORAGE_SLOT_WAIT_SECONDS', '25')))
    except ValueError:
        return 25.0


@asynccontextmanager
async def reserve_slot(gate):
    wait = slot_wait_seconds()
    if wait <= 0:
        if gate.locked():
            raise StorageError(429, 'Storage busy')
        await gate.acquire()
    else:
        try:
            await asyncio.wait_for(gate.acquire(), timeout=wait)
        except asyncio.TimeoutError:
            raise StorageError(429, 'Storage busy') from None
    try:
        yield
    finally:
        gate.release()


@lru_cache
def store():
    return Store(os.environ['STORAGE_DB_PATH'], os.environ['STORAGE_ENCRYPTION_KEY'])


def result(data=None):
    return {'code': 200, 'message': 'success', 'data': data}


def authorize(request, admin=False):
    expected = os.environ.get('STORAGE_ADMIN_TOKEN' if admin else 'STORAGE_SERVICE_TOKEN', '')
    if len(expected) < 32 or os.environ.get('STORAGE_ADMIN_TOKEN') == os.environ.get('STORAGE_SERVICE_TOKEN'):
        raise StorageError(503, 'Separate service credentials required')
    if not hmac.compare_digest(request.headers.get('authorization', ''), 'Bearer ' + expected):
        raise StorageError(401, 'Unauthorized')
    actor = request.headers.get('x-admin-user-id', '') if admin else 'service'
    if admin and (not actor.isdigit() or int(actor) <= 0):
        raise StorageError(403, 'Administrator identity required')
    return actor


async def body(request, limit):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > limit:
            raise StorageError(413, 'Request too large')
    return bytes(data)


async def payload(request, limit=64 * 1024):
    try:
        value = json.loads(await body(request, limit))
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except (ValueError, UnicodeError):
        raise StorageError(400, 'Invalid JSON') from None


@app.middleware('http')
async def errors(request, call_next):
    try:
        response = await call_next(request)
    except StorageError as error:
        response = JSONResponse({'code': error.status, 'message': error.message, 'data': None}, status_code=error.status)
    except (KeyError, TypeError, ValueError):
        response = JSONResponse({'code': 400, 'message': 'Invalid request', 'data': None}, status_code=400)
    except Exception:
        # Vendor exceptions may contain signed URLs or credentials. Never serialize them.
        response = JSONResponse({'code': 503, 'message': 'Storage operation unavailable', 'data': None}, status_code=503)
    if 'cache-control' not in response.headers:
        response.headers['cache-control'] = 'private, no-store'
    response.headers['x-content-type-options'] = 'nosniff'
    return response


def _read_proc_cpu_times():
    try:
        with open('/proc/stat', 'r', encoding='utf-8') as fh:
            parts = fh.readline().split()
        if parts and parts[0] == 'cpu' and len(parts) >= 5:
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

    mem_total_mb = None
    mem_used_mb = None
    mem_percent = None
    try:
        meminfo = {}
        with open('/proc/meminfo', 'r', encoding='utf-8') as fh:
            for line in fh:
                key, _, rest = line.partition(':')
                if rest:
                    meminfo[key.strip()] = int(rest.strip().split()[0])
        total_kb = meminfo.get('MemTotal')
        avail_kb = meminfo.get('MemAvailable', meminfo.get('MemFree'))
        if total_kb and avail_kb is not None:
            used_kb = max(0, total_kb - avail_kb)
            mem_total_mb = round(total_kb / 1024)
            mem_used_mb = round(used_kb / 1024)
            mem_percent = round((used_kb / total_kb) * 100.0, 1)
    except (OSError, ValueError):
        pass

    disk_total_gb = None
    disk_used_gb = None
    disk_percent = None
    try:
        usage = shutil.disk_usage('/')
        if usage.total > 0:
            disk_total_gb = round(usage.total / (1024 ** 3), 1)
            disk_used_gb = round(usage.used / (1024 ** 3), 1)
            disk_percent = round((usage.used / usage.total) * 100.0, 1)
    except OSError:
        pass

    return {
        'cpuPercent': cpu_percent,
        'cpuCores': cores,
        'load1m': load1m,
        'memoryUsedMb': mem_used_mb,
        'memoryTotalMb': mem_total_mb,
        'memoryPercent': mem_percent,
        'diskUsedGb': disk_used_gb,
        'diskTotalGb': disk_total_gb,
        'diskPercent': disk_percent,
    }


@app.get('/health')
def health(request: Request):
    with store().db() as db:
        if db.execute('PRAGMA user_version').fetchone()[0] != 5:
            raise StorageError(503, 'Database initialization required')
    expected = os.environ.get('STORAGE_SERVICE_TOKEN', '')
    if len(expected) >= 32 and hmac.compare_digest(request.headers.get('authorization', ''), 'Bearer ' + expected):
        return {'status': 'ok', 'hostMetrics': _collect_host_metrics()}
    return {'status': 'ok'}


@app.exception_handler(HTTPException)
async def http_error(request, error):
    return JSONResponse({'code': error.status_code, 'message': 'Endpoint not found' if error.status_code == 404 else 'Request rejected', 'data': None}, status_code=error.status_code)


@app.exception_handler(RequestValidationError)
async def validation_error(request, error):
    return JSONResponse({'code': 400, 'message': 'Invalid request', 'data': None}, status_code=400)


@app.api_route('/v1/admin/{path:path}', methods=['GET', 'PUT', 'POST', 'DELETE'])
async def admin(request: Request, path: str):
    actor = authorize(request, True)
    parts = path.split('/')
    storage = store()
    if path == 'cloud-credentials' and request.method == 'GET':
        return result(await asyncio.to_thread(storage.cloud_credentials))
    if path == 'cloud-credentials/import-spaces' and request.method == 'POST':
        return result(await asyncio.to_thread(storage.import_inline_credentials, actor))
    if path == 'cloud-credentials/phone-binding' and request.method == 'PUT':
        await asyncio.to_thread(storage.bind_cloud_credential, await payload(request), actor)
        return result()
    if len(parts) == 2 and parts[0] == 'cloud-credentials' and request.method == 'PUT':
        await asyncio.to_thread(storage.save_cloud_credential, parts[1], await payload(request), actor)
        return result()
    if len(parts) == 2 and parts[0] == 'cloud-credentials' and request.method == 'DELETE':
        await asyncio.to_thread(storage.remove_cloud_credential, parts[1], int(request.query_params.get('revision', '0')), actor)
        return result()
    if path == 'credentials'  and request.method == 'GET':
        return result(await asyncio.to_thread(storage.credential_profiles))
    if len(parts) == 2 and parts[0] == 'credentials' and request.method == 'PUT':
        await asyncio.to_thread(storage.save_credential_profile, parts[1], await payload(request), actor)
        return result()
    if path in ('spaces', 'rules', 'audit') and request.method == 'GET':
        return result(await asyncio.to_thread(storage.list, path))
    if len(parts) == 2 and parts[0] in ('spaces', 'rules') and request.method == 'PUT':
        data = await payload(request)
        await asyncio.to_thread(storage.save_space if parts[0] == 'spaces' else storage.save_rule, parts[1], data, actor)
        return result()
    if len(parts) == 3 and parts[0] == 'spaces' and parts[2] == 'test' and request.method == 'POST':
        space, credentials = storage.space(parts[1])
        # A read-only list probe never uploads or changes a bucket ACL.
        await asyncio.to_thread(storage.adapter_for(space).objects, space, credentials, '', '')
        return result({'status': 'ok'})
    if len(parts) == 3 and parts[0] == 'spaces' and parts[2] == 'objects' and request.method == 'GET':
        space, credentials = storage.space(parts[1])
        return result(await asyncio.to_thread(storage.adapter_for(space).objects, space, credentials,
                     request.query_params.get('prefix', '')[:1000], request.query_params.get('marker', '')[:2000]))
    if len(parts) == 3 and parts[0] == 'spaces' and parts[2] == 'directories' and request.method in ('PUT', 'DELETE'):
        prefix = (await payload(request))['prefix'] if request.method == 'PUT' else request.query_params.get('prefix', '')
        await asyncio.to_thread(storage.directory, parts[1], prefix, request.method == 'DELETE', actor)
        return result()
    if path == 'files' and request.method == 'GET':
        page = max(1, min(100000, int(request.query_params.get('page', '1'))))
        return result(storage.files(request.query_params.get('prefix', '')[:1000], request.query_params.get('space', ''), page))
    if len(parts) == 3 and parts[0] == 'files' and parts[2] == 'download' and request.method == 'POST':
        return result(await asyncio.to_thread(storage.download, parts[1]))
    if len(parts) == 3 and parts[0] == 'files' and parts[2] == 'reconcile' and request.method == 'POST':
        return result(await asyncio.to_thread(storage.reconcile, parts[1], actor))
    if len(parts) == 2 and parts[0] == 'files' and request.method == 'DELETE':
        await asyncio.to_thread(storage.delete, parts[1], actor)
        return result()
    raise StorageError(404, 'Not found')


@app.api_route('/v1/service-credentials/phone-login', methods=['GET', 'POST'])
async def phone_credentials(request: Request):
    actor = authorize(request, request.method == 'POST')
    if request.method == 'GET':
        return result(await asyncio.to_thread(store().resolve_phone_credential))
    # Imports use the trusted Core identity; browser traffic never receives this credential.
    return result(await asyncio.to_thread(store().import_phone_credentials, await payload(request), actor))


BUSINESS_PURPOSES = frozenset(('blog.media', 'blog.article', 'preview.html', 'recitation.audio',
                               'platform.file', 'agent.image', 'agent.attachment', 'agent.attachment-image'))


@app.api_route('/v1/objects/{purpose}', methods=['PUT', 'GET', 'DELETE'])
async def business_object(request: Request, purpose: str):
    authorize(request)
    key = request.query_params.get('key', '')
    if purpose not in BUSINESS_PURPOSES or len(key.encode()) > 1024 or not all(
        part not in ('', '.', '..') and re.fullmatch(r'[a-zA-Z0-9_.-]+', part) for part in key.split('/')
    ):
        raise StorageError(400, 'Invalid object reference')
    storage = store()
    request_key, row = await asyncio.to_thread(storage.business_object, purpose, key)
    if purpose == 'blog.media' and request.method != 'PUT' and not row:
        _, row = await asyncio.to_thread(storage.business_object, 'agent.image', key)
        if not row:
            _, row = await asyncio.to_thread(storage.business_object, 'agent.attachment-image', key)
    gate = large_slots if size_limit(purpose) > 20 * 1024 * 1024 else slots
    if request.method == 'PUT':
        if purpose == 'agent.attachment':
            raise StorageError(405, 'Use the attachment upload endpoint')
        async with reserve_slot(gate):
            data = await body(request, size_limit(purpose))
            parts = key.split('/')
            key_owner = parts[1] if purpose == 'blog.article' and len(parts) > 2 else parts[0]
            owner = request.headers.get('x-owner', '') or (key_owner if key_owner.isdigit() else 'system')
            return result(await asyncio.to_thread(storage.upload, owner, purpose, request_key, key.split('/')[-1],
                request.headers.get('content-type', 'application/octet-stream').split(';')[0], data))

    operation = request.query_params.get('operation', 'read')
    if operation not in ('read', 'url') or (request.method == 'DELETE' and operation != 'read'):
        raise StorageError(400, 'Invalid operation')
    limit = int(request.query_params.get('maxBytes', str(size_limit(purpose))))
    if not 0 < limit <= size_limit(purpose):
        raise StorageError(400, 'Invalid size limit')
    if row:
        if request.method == 'DELETE':
            await asyncio.to_thread(storage.delete, row['id'], 'service')
            return result()
        if row['status'] != 'ready':
            raise StorageError(404, 'Object not available')
        locations = [(row['space_id'], row['object_key'], row['bucket'])]
    else:
        # Operators pin historical keys to their original spaces, independently of new upload rules.
        entries = legacy_entries(purpose)
        if request.query_params.get('currentOnly') == '1':
            entries = entries[:1]
        bucket = request.query_params.get('bucket')
        locations = [(entry['space'], '/'.join(filter(None, (entry['prefix'].strip('/'), key))), entry['bucket'])
                     for entry in entries if not bucket or entry.get('bucket') == bucket]

    def access():
        for space_id, object_key, expected_bucket in locations:
            space, credentials = storage.space(space_id)
            if space['bucket'] != expected_bucket:
                raise StorageError(409, 'Object space does not match stored bucket')
            adapter = storage.adapter_for(space)
            if request.method == 'DELETE' or operation == 'url':
                try:
                    adapter.head(space, credentials, object_key)
                except Exception as error:
                    if getattr(error, 'status', None) == 404:
                        continue
                    raise
                if request.method == 'DELETE':
                    adapter.delete(space, credentials, object_key)
                    return result()
                ttl = 86400 if purpose in ('blog.media', 'agent.image') else 600 if purpose == 'recitation.audio' else 300
                return result({'url': adapter.inline_url(space, credentials, object_key, ttl)})
            value = adapter.read_object(space, credentials, object_key, limit)
            if value is not None:
                data, content_type = value
                return Response(content=data, media_type=content_type)
        if request.method == 'DELETE':
            return result()
        raise StorageError(404, 'Object not found')

    access_gate = url_slots if operation == 'url' else gate
    async with reserve_slot(access_gate):
        return await asyncio.to_thread(access)


if os.getenv('SANDBOX_TRANSFER_ENABLED') == '1':
    import sandbox_exchange
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def exchange_lifespan(_app):
        async def sweep_inputs():
            while True:
                try:
                    await asyncio.to_thread(sandbox_exchange.exchange.sweep, '/exchange/in')
                except OSError:
                    print('storage.transfer.cleanup_failed', flush=True)
                await asyncio.sleep(60)
        cleaner = asyncio.create_task(sweep_inputs())
        try:
            yield
        finally:
            cleaner.cancel()
            await asyncio.gather(cleaner, return_exceptions=True)

    app.router.lifespan_context = exchange_lifespan

    @app.post('/v1/files/sandbox-transfer')
    async def sandbox_transfer(request: Request):
        authorize(request)
        data = await payload(request, 4096)
        async with reserve_slot(slots):
            return result(await asyncio.to_thread(sandbox_exchange.transfer, store(), data))


@app.post('/v1/files')
async def upload(request: Request):
    authorize(request)
    purpose = request.headers.get('x-storage-purpose', 'agent.attachment')
    if purpose not in ('agent.attachment', 'agent.presentation'):
        raise StorageError(400, 'Invalid attachment purpose')
    async with reserve_slot(slots):
        data = await body(request, 20 * 1024 * 1024)
        from urllib.parse import unquote
        row = await asyncio.to_thread(store().upload, request.headers.get('x-owner', ''), purpose,
            request.headers.get('idempotency-key', ''), unquote(request.headers.get('x-file-name', '')),
            request.headers.get('content-type', 'application/octet-stream').split(';')[0], data)
        return result(row)


@app.post('/v1/documents')
async def document(request: Request):
    authorize(request)
    data = await payload(request, 1024 * 1024)
    if data.get('format') not in ('pdf', 'docx') or not isinstance(data.get('content'), str) or len(data['content']) > 200000:
        raise StorageError(400, 'Invalid document')
    if not isinstance(data.get('name'), str) or not data['name'].endswith('.' + data['format']):
        raise StorageError(400, 'Document name must match format')
    async with reserve_slot(slots):
        # Fixed operator-configured URL, never a caller-supplied URL. Converter stays offline.
        url = os.environ.get('DOCUMENT_CONVERTER_URL', '').rstrip('/')
        token = os.environ.get('DOCUMENT_CONVERTER_TOKEN', '')
        if not url or not token:
            raise StorageError(503, 'Document converter unavailable')
        async with httpx.AsyncClient(timeout=70, follow_redirects=False, trust_env=False) as client:
            async with client.stream('POST', url + '/v1/generate', headers={'authorization': 'Bearer ' + token},
                json={'content': data['content'], 'format': data['format'], 'title': data.get('title', '')}) as response:
                if response.status_code != 200:
                    raise StorageError(503, 'Document generation unavailable')
                output = bytearray()
                async for chunk in response.aiter_bytes():
                    output.extend(chunk)
                    if len(output) > 20 * 1024 * 1024:
                        raise StorageError(413, 'Generated document too large')
        if not output.startswith(b'%PDF-' if data['format'] == 'pdf' else b'PK'):
            raise StorageError(502, 'Invalid generated document')
        content_type = 'application/pdf' if data['format'] == 'pdf' else 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        row = await asyncio.to_thread(store().upload, data['owner'], 'agent.document',
            request.headers.get('idempotency-key', ''), data['name'], content_type, bytes(output))
        return result(row)


@app.api_route('/v1/files/{identifier}', methods=['GET', 'DELETE'])
async def file(request: Request, identifier: str):
    authorize(request)
    owner = request.headers.get('x-owner', '')
    if not owner:
        raise StorageError(400, 'Owner required')
    if request.method == 'DELETE':
        await asyncio.to_thread(store().delete, identifier, 'service', owner)
        return result()
    return result(await asyncio.to_thread(store().download, identifier, owner))


@app.get('/v1/files/{identifier}/content')
async def file_content(request: Request, identifier: str):
    authorize(request)
    owner = request.headers.get('x-owner', '')
    if not owner:
        raise StorageError(400, 'Owner required')
    limit = int(request.query_params.get('maxBytes', '0'))
    if not 0 < limit <= 20 * 1024 * 1024:
        raise StorageError(400, 'Invalid size limit')
    def read():
        storage = store()
        row = storage.file(identifier, owner)
        if row['status'] != 'ready':
            raise StorageError(404, 'Object not available')
        if row['size'] > limit:
            raise StorageError(413, 'File size not allowed')
        space, credentials = storage.space(row['space_id'])
        value = storage.adapter_for(space).read_object(space, credentials, row['object_key'], limit)
        if value is None:
            raise StorageError(404, 'Object not found')
        return Response(content=value[0], media_type=row['content_type'])
    async with reserve_slot(slots):
        return await asyncio.to_thread(read)


vision_slots = asyncio.Semaphore(1)


def vision_preview(data):
    """Fixed, bounded JPEG derivative. The signed original remains unchanged."""
    try:
        with Image.open(io.BytesIO(data), formats=['JPEG', 'PNG', 'WEBP']) as image:
            if image.width * image.height > 16_000_000 or getattr(image, 'is_animated', False):
                raise StorageError(413, 'Image exceeds preview limits')
            image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
            pixels = ImageOps.exif_transpose(image).convert('RGBA')
            canvas = Image.new('RGB', pixels.size, 'white')
            canvas.paste(pixels, mask=pixels.getchannel('A'))
            out = io.BytesIO()
            canvas.save(out, 'JPEG', quality=86)
            return out.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise StorageError(422, 'Unsupported preview image') from exc


@app.get('/v1/local-media/{space_id}/{object_key:path}')
async def local_media(request: Request, space_id: str, object_key: str):
    """Serves HMAC-signed objects stored in a local_disk space without exposing service tokens."""
    from urllib.parse import quote
    exp_raw = request.query_params.get('exp', '')
    sig = request.query_params.get('sig', '')
    dl = request.query_params.get('dl', '')
    if not exp_raw.isdigit():
        raise StorageError(403, 'Invalid signature')
    exp = int(exp_raw)
    storage = store()
    if not storage.local_adapter.verify(space_id, object_key, exp, sig, dl):
        raise StorageError(403, 'Invalid or expired signature')
    preview = request.query_params.get('preview') == 'vision' and not dl

    def read():
        space, _ = storage.space(space_id)
        if space.get('provider') != 'local_disk':
            raise StorageError(404, 'Object not found')
        value = storage.local_adapter.read_object(space, None, object_key, (20 if preview else 100) * 1024 * 1024)
        if value is None:
            raise StorageError(404, 'Object not found')
        data, content_type = value
        if preview:
            if content_type not in ('image/jpeg', 'image/png', 'image/webp'):
                raise StorageError(415, 'Unsupported preview type')
            data, content_type = vision_preview(data), 'image/jpeg'
        headers = {
            'access-control-allow-origin': '*',
            'cross-origin-resource-policy': 'cross-origin',
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-store' if dl or preview else 'public, max-age=3600',
        }
        if dl:
            headers['content-disposition'] = "attachment; filename*=UTF-8''" + quote(dl, safe='')
        return Response(content=data, media_type=content_type, headers=headers)
    async with reserve_slot(vision_slots if preview else url_slots):
        return await asyncio.to_thread(read)
