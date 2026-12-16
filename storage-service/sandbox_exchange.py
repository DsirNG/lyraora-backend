"""Private file exchange. Only registered objects; no URL or filesystem input."""
import hashlib
import re
from store import StorageError
import sandbox_transfer as exchange


def transfer(storage, request, inbox='/exchange/in', outbox='/exchange/out'):
    owner, key, index = (request.get(k) for k in ('owner', 'key', 'index'))
    try:
        if request.get('operation') == 'import':
            scope = ('output', owner, key, index)
            token = exchange.key(*scope)
            name = request.get('name')
            if not isinstance(name, str) or not name.lower().endswith('.zip'):
                raise StorageError(415, 'Unsupported transfer format')
            data = exchange.receive(outbox, scope, request['transfer'])
            if not data.startswith((b'PK\x03\x04', b'PK\x05\x06')):
                raise StorageError(415, 'Invalid archive')
            return storage.upload(str(owner), 'agent.attachment', 'sandbox/'+token, name, 'application/zip', data)
        scope = ('input', owner, key, index)
        exchange.key(*scope)
        if request.get('operation') != 'stage' or index >= 10:
            raise StorageError(400, 'Invalid transfer')
        media = request.get('mediaKey')
        if media is not None:
            if not isinstance(media, str) or not re.fullmatch(str(owner)+r'/[0-9]{4}/[0-9]{2}/[a-zA-Z0-9_-]{1,128}\.[a-zA-Z0-9]{1,8}', media):
                raise StorageError(404, 'Media unavailable')
            for purpose in ('blog.media','agent.image','agent.attachment-image'):
                _, row = storage.business_object(purpose, media)
                if row:
                    break
            if not row or not row['content_type'].startswith('image/'):
                raise StorageError(404, 'Media unavailable')
        else:
            if not isinstance(request.get('fileId'), str):
                raise StorageError(400, 'Invalid file')
            row = storage.file(request['fileId'], str(owner))
            if row['purpose'] != 'agent.attachment':
                raise StorageError(404, 'Attachment unavailable')
        if row['owner'] != str(owner) or row['status'] != 'ready':
            raise StorageError(404, 'File unavailable')
        if not 0 < row['size'] <= exchange.LIMIT:
            raise StorageError(413, 'Invalid file size')
        space, credentials = storage.space(row['space_id'])
        if space['bucket'] != row['bucket']:
            raise StorageError(409, 'Storage mismatch')
        value = storage.adapter_for(space).read_object(space, credentials, row['object_key'], row['size'])
        if not value or len(value[0]) != row['size'] or hashlib.sha256(value[0]).hexdigest() != row['sha256']:
            raise StorageError(409, 'Object mismatch')
        return {'transfer':exchange.publish(inbox, scope, value[0]), 'contentType':row['content_type']}
    except (TypeError, ValueError, KeyError, FileNotFoundError):
        raise StorageError(409, 'Invalid or expired transfer') from None
    except (BufferError, OSError):
        raise StorageError(503, 'Transfer unavailable') from None
