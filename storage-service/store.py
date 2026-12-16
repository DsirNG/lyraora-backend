"""Owns immutable physical locations, credential encryption and upload lifecycle."""
import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import sqlite3
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlparse

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

BUSINESS_LIMITS = {'platform.file': 50 * 1024 * 1024, 'recitation.audio': 100 * 1024 * 1024}


def size_limit(purpose):
    return BUSINESS_LIMITS.get(purpose, 20 * 1024 * 1024)


DEFAULT_RULES = (
    ('agent.document', 'Agent 生成文档', 'agent-attachments/{owner}/documents/{yyyy}/{mm}', 'pdf,docx'),
    ('agent.attachment', 'Agent 对话附件', 'agent-attachments/{owner}', 'zip,pdf,txt,md,json,html,xml,doc,docx,rtf,odt,ppt,pptx,csv,xls,xlsx,tsv,java,js,jsx,ts,tsx,py,css,png,jpg,jpeg,webp,gif,mp3,m4a,wav,aac,ogg,opus,flac,webm'),
    ('agent.attachment-image', 'Agent 对话图片', 'agent-attachments/{owner}/images/{yyyy}/{mm}', 'png,jpg,webp,gif'),
    ('agent.image', 'Agent 生成图片', 'photos/agent/{owner}/{yyyy}/{mm}', 'png,jpg,webp,gif'),
    ('agent.presentation', 'Agent 演示文稿', 'agent-attachments/{owner}/presentations/{yyyy}/{mm}', 'pptx,json,png'),
    ('blog.media', '博客媒体', 'photos/blog/{owner}/{yyyy}/{mm}', 'png,jpg,webp,gif'),
    ('blog.article', '博客文章正文', 'article-content/{owner}/{yyyy}/{mm}', 'md'),
    ('preview.html', 'HTML 沙盒预览', 'blog-html-preview/{yyyy}/{mm}', 'html'),
    ('recitation.audio', '背诵录音', 'recitations/{owner}/{yyyy}/{mm}', 'mp3,aac,wav,m4a,ogg,opus,amr,audio'),
    ('platform.file', '平台集成文件', 'platform-files/{owner}/{yyyy}/{mm}', '*'),
)

LEGACY_PURPOSES = ('agent.attachment', 'blog.media', 'blog.article', 'preview.html', 'recitation.audio', 'platform.file')


def legacy_entries(purpose):
    try:
        entries = json.loads(os.environ.get('STORAGE_LEGACY_LOCATIONS', '{}')).get(purpose)
        if not isinstance(entries, list) or not entries:
            raise ValueError()
        for entry in entries:
            prefix = entry['prefix']
            if not isinstance(prefix, str) or (prefix and not all(re.fullmatch(r'[a-zA-Z0-9_.-]+', part)
                and part not in ('.', '..') for part in prefix.strip('/').split('/'))):
                raise ValueError()
            if not re.fullmatch(r'[a-z0-9-]{1,48}', entry['space']) or not re.fullmatch(r'[a-z0-9-]{3,63}', entry['bucket']):
                raise ValueError()
        return entries
    except (ValueError, KeyError, AttributeError, TypeError):
        raise StorageError(503, 'Historical object locations not configured') from None


class StorageError(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


def now():
    return datetime.now(timezone.utc).isoformat()


def endpoint(value, region, internal=True):
    suffix = r'(?:-internal)?' if internal else ''
    if not re.fullmatch(r'https://oss-' + re.escape(region) + suffix + r'\.aliyuncs\.com', value):
        raise StorageError(400, 'Invalid OSS endpoint')
    return value


def public_origin(value):
    if not isinstance(value, str):
        raise StorageError(400, 'Invalid public endpoint')
    parsed = urlparse(value.strip())
    if parsed.scheme != 'https' or not parsed.netloc or parsed.username or parsed.password or parsed.path not in ('', '/') or parsed.query or parsed.fragment:
        raise StorageError(400, 'Local storage endpoint must be an HTTPS origin')
    return f'{parsed.scheme}://{parsed.netloc}'


class LocalDiskAdapter:
    """Stores objects directly on the host filesystem under STORAGE_LOCAL_ROOT/<bucket>/."""

    def __init__(self, root_dir, signing_key):
        self.root = Path(root_dir).resolve()
        self.signing_key = hashlib.sha256(b'local-media-v1:' + signing_key).digest()

    def _bucket_root(self, space):
        bucket = space['bucket']
        if not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', bucket):
            raise StorageError(400, 'Invalid bucket')
        return (self.root / bucket).resolve()

    def _resolve(self, space, key, allow_dir=False):
        if not isinstance(key, str) or '\x00' in key or '\\' in key:
            raise StorageError(400, 'Invalid object key')
        stripped = key.strip('/') if allow_dir else key.lstrip('/')
        if not stripped and not allow_dir:
            raise StorageError(400, 'Invalid object key')
        parts = [p for p in stripped.split('/') if p]
        if any(p in ('.', '..') for p in parts):
            raise StorageError(400, 'Invalid object key')
        bucket_root = self._bucket_root(space)
        target = (bucket_root / '/'.join(parts)).resolve() if parts else bucket_root
        try:
            target.relative_to(bucket_root)
        except ValueError:
            raise StorageError(400, 'Invalid object key') from None
        return target

    def sign(self, space_id, key, exp, download_name=''):
        payload = f'{space_id}\n{key}\n{exp}\n{download_name}'.encode('utf-8')
        return hmac.new(self.signing_key, payload, hashlib.sha256).hexdigest()

    def verify(self, space_id, key, exp, sig, download_name=''):
        if not isinstance(sig, str) or not sig:
            return False
        if type(exp) is not int or exp < int(time.time()):
            return False
        expected = self.sign(space_id, key, exp, download_name)
        return hmac.compare_digest(expected, sig)

    def put(self, space, credentials, key, data, content_type):
        if key.endswith('/'):
            target = self._resolve(space, key, allow_dir=True)
            target.mkdir(parents=True, exist_ok=True)
            return
        target = self._resolve(space, key)
        if target.exists():
            raise StorageError(409, 'Object already exists')
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(dir=str(target.parent), prefix='.tmp-')
        try:
            with os.fdopen(fd, 'wb') as fh:
                fh.write(data)
            os.replace(tmp_path, target)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    def head(self, space, credentials, key):
        target = self._resolve(space, key)
        if not target.is_file():
            raise StorageError(404, 'Object not found')
        h = hashlib.sha256()
        size = 0
        with open(target, 'rb') as fh:
            for chunk in iter(lambda: fh.read(65536), b''):
                size += len(chunk)
                h.update(chunk)
        return {'size': size, 'sha256': h.hexdigest()}

    def delete(self, space, credentials, key):
        if key.endswith('/'):
            target = self._resolve(space, key, allow_dir=True)
            if target.is_dir():
                try:
                    target.rmdir()
                except OSError:
                    raise StorageError(409, 'Directory is not empty') from None
            return
        target = self._resolve(space, key)
        try:
            target.unlink()
        except FileNotFoundError:
            pass

    def url(self, space, credentials, key, name):
        exp = int(time.time()) + 300
        sig = self.sign(space['id'], key, exp, name)
        base = space['download_endpoint'].rstrip('/')
        return f"{base}/v1/local-media/{quote(space['id'], safe='')}/{quote(key, safe='/')}?exp={exp}&dl={quote(name, safe='')}&sig={sig}"

    def inline_url(self, space, credentials, key, ttl):
        exp = int(time.time()) + int(ttl)
        sig = self.sign(space['id'], key, exp)
        base = space['download_endpoint'].rstrip('/')
        return f"{base}/v1/local-media/{quote(space['id'], safe='')}/{quote(key, safe='/')}?exp={exp}&sig={sig}"

    def read_object(self, space, credentials, key, limit):
        target = self._resolve(space, key)
        if not target.is_file():
            return None
        size = target.stat().st_size
        if size > limit:
            raise StorageError(413, 'File size not allowed')
        data = target.read_bytes()
        content_type = mimetypes.guess_type(key)[0] or 'application/octet-stream'
        return data, content_type

    def objects(self, space, credentials, prefix, marker):
        bucket_root = self._bucket_root(space)
        bucket_root.mkdir(parents=True, exist_ok=True)
        clean_prefix = prefix.lstrip('/') if prefix else ''
        if clean_prefix and not clean_prefix.endswith('/'):
            parent_rel = clean_prefix.rsplit('/', 1)[0] + '/' if '/' in clean_prefix else ''
        else:
            parent_rel = clean_prefix
        base_dir = self._resolve(space, parent_rel, allow_dir=True) if parent_rel else bucket_root
        directories, files = [], []
        if base_dir.is_dir():
            for entry in sorted(base_dir.iterdir(), key=lambda p: p.name):
                if entry.name.startswith('.tmp-'):
                    continue
                rel = entry.relative_to(bucket_root).as_posix()
                if entry.is_dir():
                    rel_dir = rel + '/'
                    if rel_dir.startswith(clean_prefix) and (not marker or rel_dir > marker):
                        directories.append(rel_dir)
                elif entry.is_file():
                    if rel.startswith(clean_prefix) and (not marker or rel > marker):
                        files.append({'objectKey': rel, 'size': entry.stat().st_size})
        combined = [('d', d) for d in directories] + [('f', f) for f in files]
        combined.sort(key=lambda item: item[1] if item[0] == 'd' else item[1]['objectKey'])
        truncated = len(combined) > 100
        page = combined[:100]
        next_marker = None
        if truncated and page:
            last = page[-1]
            next_marker = last[1] if last[0] == 'd' else last[1]['objectKey']
        return {
            'directories': [item[1] for item in page if item[0] == 'd'],
            'objects': [item[1] for item in page if item[0] == 'f'],
            'nextMarker': next_marker,
        }


class OssAdapter:
    def bucket(self, space, credentials, download=False):
        import oss2
        auth = oss2.AuthV4(credentials['accessKeyId'], credentials['accessKeySecret'])
        return oss2.Bucket(auth, space['download_endpoint'] if download else space['endpoint'],
                           space['bucket'], region=space['region'], connect_timeout=20)

    def put(self, space, credentials, key, data, content_type):
        self.bucket(space, credentials).put_object(key, data, headers={
            'Content-Type': content_type, 'x-oss-forbid-overwrite': 'true',
            'x-oss-meta-sha256': hashlib.sha256(data).hexdigest()})

    def head(self, space, credentials, key):
        response = self.bucket(space, credentials).head_object(key)
        return {'size': int(response.content_length), 'sha256': response.headers.get('x-oss-meta-sha256')}

    def delete(self, space, credentials, key):
        self.bucket(space, credentials).delete_object(key)

    def url(self, space, credentials, key, name):
        from urllib.parse import quote
        return self.bucket(space, credentials, True).sign_url('GET', key, 300, slash_safe=True,
            params={'response-content-disposition': "attachment; filename*=UTF-8''" + quote(name, safe='')})

    def inline_url(self, space, credentials, key, ttl):
        return self.bucket(space, credentials, True).sign_url('GET', key, ttl, slash_safe=True)

    def read_object(self, space, credentials, key, limit):
        import oss2
        try:
            response = self.bucket(space, credentials).get_object(key)
        except oss2.exceptions.NoSuchKey:
            return None
        try:
            if response.content_length is not None and response.content_length > limit:
                raise StorageError(413, 'File size not allowed')
            data = response.read(limit + 1)
            if len(data) > limit:
                raise StorageError(413, 'File size not allowed')
            return data, response.headers.get('Content-Type', 'application/octet-stream')
        finally:
            response.close()

    def objects(self, space, credentials, prefix, marker):
        result = self.bucket(space, credentials).list_objects(prefix=prefix, delimiter='/', marker=marker, max_keys=100)
        return {'directories': result.prefix_list, 'objects': [
            {'objectKey': item.key, 'size': item.size} for item in result.object_list],
            'nextMarker': result.next_marker if result.is_truncated else None}


class Store:
    def __init__(self, path, key, adapter=None, local_root=None):
        self.path = path
        try:
            decoded_key = base64.b64decode(key, validate=True)
        except ValueError:
            raise StorageError(503, 'Storage encryption is not configured') from None
        if len(decoded_key) != 32:
            raise StorageError(503, 'Storage encryption is not configured')
        self.cipher = AESGCM(decoded_key)
        self.adapter = adapter or OssAdapter()
        self.local_adapter = LocalDiskAdapter(local_root or os.environ.get('STORAGE_LOCAL_ROOT', '/data/local-spaces'), decoded_key)

    def adapter_for(self, space):
        return self.local_adapter if space.get('provider') == 'local_disk' else self.adapter

    @contextmanager
    def db(self):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA foreign_keys=ON')
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def init(self):
        with self.db() as db:
            db.executescript(Path(__file__).with_name('schema.sql').read_text(encoding='utf8'))
            db.execute('PRAGMA user_version=1')
        self.migrate_credentials()
        self.migrate_rule_names()
        self.migrate_cloud_credentials()
        self.migrate_local_disk()

    def migrate_credentials(self):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version in (2, 3, 4, 5):
                return
            if version != 1:
                raise StorageError(503, 'Unsupported storage schema')
            db.execute('''CREATE TABLE credential_profiles (
                id TEXT PRIMARY KEY, -- 凭据标识
                name TEXT NOT NULL, -- 管理端名称
                ciphertext TEXT NOT NULL, -- AES-GCM 凭据密文
                is_default INTEGER NOT NULL CHECK(is_default IN (0,1)) -- 是否为全局默认
            )''')
            db.execute('CREATE UNIQUE INDEX one_default_credential ON credential_profiles(is_default) WHERE is_default=1')
            db.execute('ALTER TABLE spaces ADD COLUMN credential_id TEXT REFERENCES credential_profiles(id)') # 空间指定凭据
            db.execute('PRAGMA user_version=2')

    def migrate_rule_names(self):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version in (3, 4, 5):
                return
            if version != 2:
                raise StorageError(503, 'Unsupported storage schema')
            db.execute("ALTER TABLE rules ADD COLUMN name TEXT NOT NULL DEFAULT ''") # 功能显示名称
            db.execute("UPDATE rules SET name=CASE purpose WHEN 'agent.document' THEN 'Agent 生成文档' WHEN 'agent.attachment' THEN 'Agent 对话附件' ELSE purpose END")
            db.execute('PRAGMA user_version=3')

    def credential_profiles(self):
        with self.db() as db:
            return [dict(row) for row in db.execute(
                'SELECT id,name,is_default FROM credential_profiles ORDER BY is_default DESC,id')]

    def migrate_cloud_credentials(self):
        """Explicit v3 -> v4 migration; existing profile IDs and encryption stay intact."""
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version in (4, 5):
                return
            if version != 3:
                raise StorageError(503, 'Unsupported storage schema')
            db.execute("ALTER TABLE credential_profiles ADD COLUMN revision INTEGER NOT NULL DEFAULT 1") # 凭证乐观锁版本
            db.execute('''CREATE TABLE credential_bindings (
                purpose TEXT PRIMARY KEY CHECK(purpose='phone-login'), -- 固定服务用途，禁止任意解密查询
                credential_id TEXT NOT NULL REFERENCES credential_profiles(id), -- 引用中心凭证
                revision INTEGER NOT NULL DEFAULT 1 -- 绑定乐观锁版本
            )''')
            db.execute('PRAGMA user_version=4')

    def migrate_local_disk(self):
        """Explicit v4 -> v5 migration adding space provider (aliyun_oss | local_disk)."""
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version == 5:
                return
            if version != 4:
                raise StorageError(503, 'Unsupported storage schema')
            db.execute("ALTER TABLE spaces ADD COLUMN provider TEXT NOT NULL DEFAULT 'aliyun_oss'")
            db.execute('PRAGMA user_version=5')

    def cloud_credentials(self):
        with self.db() as db:
            profiles = []
            for row in db.execute('SELECT id,name,is_default,revision FROM credential_profiles ORDER BY is_default DESC,id'):
                item = dict(row)
                item['provider'] = 'aliyun'
                item['usages'] = [{'kind': 'space', 'id': s['id'], 'name': s['name']} for s in db.execute(
                    "SELECT id,name FROM spaces WHERE COALESCE(provider,'aliyun_oss')='aliyun_oss' AND (credential_id=? OR (credential_id IS NULL AND COALESCE(credentials,'')='' AND ?=1))", (row['id'], row['is_default']))]
                item['usages'] += [{'kind': 'phone-login', 'id': b['purpose']} for b in db.execute(
                    'SELECT purpose FROM credential_bindings WHERE credential_id=?', (row['id'],))]
                profiles.append(item)
            binding = db.execute("SELECT credential_id,revision FROM credential_bindings WHERE purpose='phone-login'").fetchone()
            return {'records': profiles, 'phoneBinding': dict(binding) if binding else {'credential_id': '', 'revision': 0}}

    def save_cloud_credential(self, identifier, payload, actor):
        # Serialize revision checks and encryption changes in the same SQLite transaction.
        revision = payload.get('revision')
        if type(revision) is not int or revision < 0:
            raise StorageError(400, 'Invalid revision')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT revision FROM credential_profiles WHERE id=?', (identifier,)).fetchone()
            if (old['revision'] if old else 0) != revision:
                raise StorageError(409, 'Credential changed; refresh before saving')
            self._save_profile(db, identifier, payload, actor)
            db.execute('UPDATE credential_profiles SET revision=? WHERE id=?', (revision + 1, identifier))

    def bind_cloud_credential(self, payload, actor):
        identifier, revision = payload.get('credential_id'), payload.get('revision')
        if not isinstance(identifier, str) or type(revision) is not int or revision < 0:
            raise StorageError(400, 'Invalid credential binding')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute("SELECT revision FROM credential_bindings WHERE purpose='phone-login'").fetchone()
            if (old['revision'] if old else 0) != revision:
                raise StorageError(409, 'Binding changed; refresh before saving')
            if identifier and not db.execute('SELECT id FROM credential_profiles WHERE id=?', (identifier,)).fetchone():
                raise StorageError(400, 'Credential does not exist')
            if identifier:
                db.execute("INSERT INTO credential_bindings VALUES('phone-login',?,?) ON CONFLICT(purpose) DO UPDATE SET credential_id=excluded.credential_id,revision=excluded.revision", (identifier,revision + 1))
            else:
                raise StorageError(400, 'Select a credential before binding')
            self.audit(db, actor, 'credential.bind', 'phone-login:' + identifier)

    def remove_cloud_credential(self, identifier, revision, actor):
        if type(revision) is not int or revision < 1:
            raise StorageError(400, 'Invalid revision')
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT is_default,revision FROM credential_profiles WHERE id=?', (identifier,)).fetchone()
            if not old or old['revision'] != revision:
                raise StorageError(409, 'Credential changed; refresh before deleting')
            if old['is_default'] or db.execute('SELECT 1 FROM spaces WHERE credential_id=?', (identifier,)).fetchone() or db.execute('SELECT 1 FROM credential_bindings WHERE credential_id=?', (identifier,)).fetchone():
                raise StorageError(409, 'Credential is still in use')
            db.execute('DELETE FROM credential_profiles WHERE id=?', (identifier,))
            self.audit(db, actor, 'credential.delete', identifier)

    def resolve_phone_credential(self):
        with self.db() as db:
            row = db.execute("SELECT ciphertext FROM credential_profiles JOIN credential_bindings ON credential_id=id WHERE purpose='phone-login'").fetchone()
            return self.decrypt(row['ciphertext']) if row else None

    def import_inline_credentials(self, actor):
        imported = 0
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            spaces = db.execute("SELECT id,name,credentials FROM spaces WHERE credentials!='' AND credential_id IS NULL").fetchall()
            if len(spaces) + db.execute('SELECT COUNT(*) FROM credential_profiles').fetchone()[0] > 200:
                raise StorageError(409, 'Credential limit reached')
            for space in spaces:
                identifier = 'import-' + hashlib.sha256(space['id'].encode()).hexdigest()[:32]
                if db.execute('SELECT 1 FROM credential_profiles WHERE id=?', (identifier,)).fetchone():
                    raise StorageError(409, 'Imported credential identifier already exists')
                db.execute('INSERT INTO credential_profiles(id,name,ciphertext,is_default,revision) VALUES(?,?,?,0,1)', (identifier,space['name'][:80] + ' RAM',space['credentials']))
                db.execute("UPDATE spaces SET credential_id=?,credentials='' WHERE id=?", (identifier,space['id']))
                self.audit(db, actor, 'credential.import-space', space['id'])
                imported += 1
        return {'imported': imported}

    def import_phone_credentials(self, payload, actor):
        # Import is explicit, creates a separate profile, and never overwrites a bound account.
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute("SELECT 1 FROM credential_bindings WHERE purpose='phone-login'").fetchone():
                raise StorageError(409, 'Phone credential already bound')
            identifier = 'phone-' + uuid.uuid4().hex
            self._save_profile(db, identifier, {'name': 'Phone login RAM', 'is_default': False, 'credentials': payload}, actor)
            db.execute("INSERT INTO credential_bindings VALUES('phone-login',?,1)", (identifier,))
            self.audit(db, actor, 'credential.import-phone', identifier)
        return {'id': identifier}

    def save_credential_profile(self, identifier, payload, actor):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            self._save_profile(db, identifier, payload, actor)
            db.execute('UPDATE credential_profiles SET revision=revision+1 WHERE id=?', (identifier,))

    def _save_profile(self, db, identifier, payload, actor):
        name = payload.get('name')
        if not isinstance(identifier, str) or not re.fullmatch(r'[a-z0-9-]{1,48}', identifier) or identifier in ('phone-binding', 'import-spaces', 'import-phone') or not isinstance(name, str) or not 1 <= len(name.strip()) <= 100:
            raise StorageError(400, 'Invalid credential profile')
        default = payload.get('is_default')
        if type(default) is not bool:
            raise StorageError(400, 'Invalid default selection')
        credentials = payload.get('credentials')
        old = db.execute('SELECT ciphertext FROM credential_profiles WHERE id=?', (identifier,)).fetchone()
        if not old and db.execute('SELECT COUNT(*) FROM credential_profiles').fetchone()[0] >= 200:
            raise StorageError(409, 'Credential limit reached')
        if credentials is not None:
            keys = ('accessKeyId', 'accessKeySecret')
            if not isinstance(credentials, dict) or any(not isinstance(credentials.get(k), str) or not 1 <= len(credentials[k]) <= 256 for k in keys):
                raise StorageError(400, 'Provide both credential fields')
            ciphertext = self.encrypt({k: credentials[k] for k in keys})
        elif old:
            ciphertext = old['ciphertext']
        else:
            raise StorageError(400, 'Credentials required')
        if default:
            db.execute('UPDATE credential_profiles SET is_default=0,revision=revision+1 WHERE is_default=1 AND id!=?', (identifier,))
        db.execute('''INSERT INTO credential_profiles(id,name,ciphertext,is_default) VALUES(?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,ciphertext=excluded.ciphertext,is_default=excluded.is_default''',
            (identifier, name.strip(), ciphertext, int(default)))
        self.audit(db, actor, 'credential.save', identifier)


    def effective_credentials(self, db, space):
        if space['credential_id']:
            profile = db.execute('SELECT ciphertext FROM credential_profiles WHERE id=?', (space['credential_id'],)).fetchone()
            return profile['ciphertext'] if profile else None
        if space['credentials']:
            return space['credentials']
        profile = db.execute('SELECT ciphertext FROM credential_profiles WHERE is_default=1').fetchone()
        return profile['ciphertext'] if profile else None

    def encrypt(self, value):
        nonce = os.urandom(12)
        return 'v1:' + base64.b64encode(nonce + self.cipher.encrypt(nonce, json.dumps(value).encode(), b'oss-space-v1')).decode()

    def decrypt(self, value):
        if not value.startswith('v1:'):
            raise StorageError(503, 'Credential version unavailable')
        data = base64.b64decode(value[3:])
        return json.loads(self.cipher.decrypt(data[:12], data[12:], b'oss-space-v1'))

    def audit(self, db, actor, action, target):
        db.execute('INSERT INTO audit(actor,action,target,created_at) VALUES(?,?,?,?)', (actor, action, target, now()))

    def list(self, table):
        if table not in ('spaces', 'rules', 'audit'):
            raise StorageError(400, 'Invalid resource')
        with self.db() as db:
            rows = [dict(row) for row in db.execute('SELECT * FROM ' + table + (' ORDER BY id DESC LIMIT 100' if table == 'audit' else ''))]
            if table == 'spaces':
                for row in rows:
                    is_local = row.get('provider') == 'local_disk'
                    row['provider'] = 'local_disk' if is_local else 'aliyun_oss'
                    row['hasCredentials'] = True if is_local else bool(self.effective_credentials(db, row))
                    row['credentialSource'] = 'local' if is_local else ('profile' if row['credential_id'] else 'inline' if row['credentials'] else 'default')
        for row in rows:
            if table == 'spaces':
                row.pop('credentials')
            if table == 'rules':
                row['extensions'] = json.loads(row['extensions'])
                row['enabled'] = bool(row['enabled'])
        return rows

    def save_space(self, identifier, payload, actor):
        if not re.fullmatch(r'[a-z0-9-]{1,48}', identifier):
            raise StorageError(400, 'Invalid space ID')
        if not isinstance(payload.get('name'), str) or not 1 <= len(payload['name']) <= 100:
            raise StorageError(400, 'Invalid space name')
        with self.db() as db:
            old = db.execute('SELECT * FROM spaces WHERE id=?', (identifier,)).fetchone()
            provider = payload.get('provider', old['provider'] if old else 'aliyun_oss')
            if provider not in ('aliyun_oss', 'local_disk'):
                raise StorageError(400, 'Invalid storage provider')
            if old and old['provider'] != provider:
                raise StorageError(409, 'Create a new space to change storage provider')
            if provider == 'local_disk':
                region = payload.get('region') or 'local'
                bucket = payload['bucket']
                if not re.fullmatch(r'[a-z0-9-]{3,60}', region) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', bucket):
                    raise StorageError(400, 'Invalid region or bucket')
                if old and (old['bucket'] != bucket or old['region'] != region):
                    raise StorageError(409, 'Create a new space to change bucket or region')
                dl_endpoint = public_origin(payload.get('download_endpoint') or payload.get('endpoint'))
                up_endpoint = public_origin(payload.get('endpoint') or dl_endpoint)
                db.execute(
                    'INSERT INTO spaces(id,name,region,bucket,endpoint,download_endpoint,credentials,credential_id,provider) VALUES(?,?,?,?,?,?,?,?,?) '
                    'ON CONFLICT(id) DO UPDATE SET name=excluded.name, endpoint=excluded.endpoint, download_endpoint=excluded.download_endpoint',
                    (identifier, payload['name'], region, bucket, up_endpoint, dl_endpoint, '', None, 'local_disk'),
                )
                self.audit(db, actor, 'space.save', identifier)
                return
            region, bucket = payload['region'], payload['bucket']
            if not re.fullmatch(r'[a-z0-9-]{3,60}', region) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', bucket):
                raise StorageError(400, 'Invalid region or bucket')
            endpoint(payload['endpoint'], region)
            endpoint(payload['download_endpoint'], region, False)
            if old and (old['bucket'] != bucket or old['region'] != region):
                raise StorageError(409, 'Create a new space to change bucket or region')
            credentials = payload.get('credentials')
            if credentials and any(not isinstance(credentials.get(key), str) or not 1 <= len(credentials[key]) <= 256 for key in ('accessKeyId', 'accessKeySecret')):
                raise StorageError(400, 'Invalid credential fields')
            encrypted = self.encrypt(credentials) if credentials and credentials.get('accessKeyId') and credentials.get('accessKeySecret') else old['credentials'] if old else None
            if credentials and not (credentials.get('accessKeyId') and credentials.get('accessKeySecret')):
                raise StorageError(400, 'Provide both credential fields')
            credential_id = payload.get('credential_id', old['credential_id'] if old else None)
            if credential_id is not None and (not isinstance(credential_id, str) or not db.execute(
                'SELECT id FROM credential_profiles WHERE id=?', (credential_id,)).fetchone()):
                raise StorageError(400, 'Unknown credential profile')
            if 'credential_id' in payload and not credentials:
                encrypted = ''
            if not encrypted and not old and 'credential_id' not in payload:
                raise StorageError(400, 'Credentials required')
            db.execute(
                'INSERT INTO spaces(id,name,region,bucket,endpoint,download_endpoint,credentials,credential_id,provider) VALUES(?,?,?,?,?,?,?,?,?) '
                'ON CONFLICT(id) DO UPDATE SET name=excluded.name, endpoint=excluded.endpoint, download_endpoint=excluded.download_endpoint, credentials=excluded.credentials, credential_id=excluded.credential_id',
                (identifier, payload['name'], region, bucket, payload['endpoint'], payload['download_endpoint'], encrypted or '', credential_id, 'aliyun_oss'),
            )
            self.audit(db, actor, 'space.save', identifier)

    def save_rule(self, purpose, payload, actor):
        name = payload.get('name')
        if name is not None and (not isinstance(name, str) or not 1 <= len(name.strip()) <= 100):
            raise StorageError(400, 'Invalid rule name')
        prefix = payload['prefix'].strip('/')
        stripped = re.sub(r'\{(owner|yyyy|mm)\}', 'value', prefix)
        if not re.fullmatch(r'[a-z][a-z0-9.-]{0,63}', purpose) or not re.fullmatch(r'[a-zA-Z0-9_/-]{1,240}', stripped) or '..' in prefix or '//' in prefix:
            raise StorageError(400, 'Invalid purpose or prefix template')
        extensions = payload['extensions']
        if not isinstance(extensions, list) or not extensions or len(extensions) > 60 or any(
            not isinstance(item, str) or not (re.fullmatch(r'[a-z0-9]{1,16}', item) or (purpose == 'platform.file' and item in ('*', '-')))
            for item in extensions
        ):
            raise StorageError(400, 'Invalid extensions')
        if type(payload['max_bytes']) is not int or not 1 <= payload['max_bytes'] <= size_limit(purpose) or type(payload['enabled']) is not bool:
            raise StorageError(400, 'Invalid maximum size')
        with self.db() as db:
            if not db.execute('SELECT id FROM spaces WHERE id=?', (payload['space_id'],)).fetchone():
                raise StorageError(404, 'Space not found')
            existing = db.execute('SELECT name FROM rules WHERE purpose=?', (purpose,)).fetchone()
            display_name = name.strip() if name is not None else (existing['name'] if existing else purpose)
            db.execute('INSERT INTO rules(purpose,space_id,prefix,max_bytes,extensions,enabled,name) VALUES(?,?,?,?,?,?,?) ON CONFLICT(purpose) DO UPDATE SET space_id=excluded.space_id,prefix=excluded.prefix,max_bytes=excluded.max_bytes,extensions=excluded.extensions,enabled=excluded.enabled,name=excluded.name',
                       (purpose, payload['space_id'], prefix, payload['max_bytes'], json.dumps(extensions), int(payload['enabled']), display_name))
            self.audit(db, actor, 'rule.save', purpose)

    def seed_rules(self, space_id):
        self.space(space_id)
        # Keep existing operator choices, including disabled rules.
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            for purpose, name, prefix, extensions in DEFAULT_RULES:
                changed = db.execute('INSERT INTO rules(purpose,space_id,prefix,max_bytes,extensions,enabled,name) '
                    'VALUES(?,?,?,?,?,1,?) ON CONFLICT(purpose) DO NOTHING',
                    (purpose, space_id, prefix, size_limit(purpose), json.dumps(extensions.split(',')), name))
                if changed.rowcount:
                    self.audit(db, 'setup', 'rule.seed', purpose)

    def verify_cutover(self):
        rules = {row['purpose']: row for row in self.list('rules')}
        for purpose, *_ in DEFAULT_RULES:
            rule = rules.get(purpose)
            if not rule or not rule['enabled']:
                raise StorageError(409, 'Upload rule missing or disabled: ' + purpose)
            self.space(rule['space_id'])
        for purpose in LEGACY_PURPOSES:
            for entry in legacy_entries(purpose):
                space, credentials = self.space(entry['space'])
                if space['bucket'] != entry['bucket']:
                    raise StorageError(409, 'Historical bucket does not match space: ' + purpose)
                prefix = entry['prefix'].strip('/')
                try:
                    self.adapter_for(space).objects(space, credentials, prefix + '/' if prefix else '', '')
                except Exception:
                    raise StorageError(503, 'Historical prefix cannot be listed: ' + purpose) from None

    def space(self, identifier):
        with self.db() as db:
            row = db.execute('SELECT * FROM spaces WHERE id=?', (identifier,)).fetchone()
            encrypted = self.effective_credentials(db, row) if row and row['provider'] != 'local_disk' else None
        if not row:
            raise StorageError(404, 'Space not found')
        space = dict(row)
        space.pop('credentials')
        if space.get('provider') == 'local_disk':
            return space, None
        if not encrypted:
            raise StorageError(409, 'OSS credentials required for this space')
        return space, self.decrypt(encrypted)

    def upload(self, owner, purpose, request_key, name, content_type, data):
        if not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', owner) or not re.fullmatch(r'[a-zA-Z0-9_:/.-]{1,160}', request_key):
            raise StorageError(400, 'Invalid owner or idempotency key')
        if not name or len(name) > 255 or any(ord(char) < 32 or char in ('/', chr(92)) for char in name) or not re.fullmatch(r'[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+', content_type):
            raise StorageError(400, 'Invalid file metadata')
        digest = hashlib.sha256(data).hexdigest()
        with self.db() as db:
            # Reserve atomically; no network operation holds the database transaction.
            db.execute('BEGIN IMMEDIATE')
            previous = db.execute('SELECT * FROM files WHERE request_key=?', (request_key,)).fetchone()
            if previous:
                if (previous['owner'], previous['purpose'], previous['sha256'], previous['name'], previous['content_type']) != (owner, purpose, digest, name, content_type):
                    raise StorageError(409, 'Idempotency key conflict')
                if previous['status'] == 'ready':
                    return dict(previous)
                raise StorageError(409, 'Upload pending reconciliation; use a new request key')
            rule = db.execute('SELECT * FROM rules WHERE purpose=? AND enabled=1', (purpose,)).fetchone()
            if not rule:
                raise StorageError(409, 'Storage rule unavailable')
            extension = name.rsplit('.', 1)[-1].lower() if '.' in name else ''
            allowed = json.loads(rule['extensions'])
            if (extension or '-') not in allowed and '*' not in allowed:
                raise StorageError(415, 'File extension not allowed')
            if not 0 < len(data) <= rule['max_bytes']:
                raise StorageError(413, 'File size not allowed')
            space = db.execute('SELECT * FROM spaces WHERE id=?', (rule['space_id'],)).fetchone()
            if space['provider'] != 'local_disk' and not self.effective_credentials(db, space):
                raise StorageError(409, 'OSS credentials required for this space')
            identifier = str(uuid.uuid4())
            stamp = datetime.now(timezone.utc)
            prefix = rule['prefix'].replace('{owner}', owner).replace('{yyyy}', stamp.strftime('%Y')).replace('{mm}', stamp.strftime('%m'))
            db.execute('INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       (identifier, owner, purpose, space['id'], space['bucket'], prefix + '/' + identifier + ('.' + extension if extension else ''),
                        name, content_type, len(data), digest, 'pending', request_key, now()))
        row = self.file(identifier)
        space, credentials = self.space(row['space_id'])
        adapter = self.adapter_for(space)
        adapter.put(space, credentials, row['object_key'], data, content_type)
        if adapter.head(space, credentials, row['object_key']) != {'size': len(data), 'sha256': digest}:
            raise StorageError(502, 'Uploaded size verification failed')
        with self.db() as db:
            db.execute("UPDATE files SET status='ready' WHERE id=? AND status='pending'", (identifier,))
            self.audit(db, 'service', 'file.upload', identifier)
        return self.file(identifier)

    def business_object(self, purpose, key):
        request_key = 'object/' + hashlib.sha256((purpose + '\0' + key).encode()).hexdigest()
        with self.db() as db:
            row = db.execute('SELECT * FROM files WHERE request_key=? AND purpose=?', (request_key, purpose)).fetchone()
        return request_key, dict(row) if row else None

    def reconcile(self, identifier, actor):
        row = self.file(identifier)
        if row['status'] == 'ready':
            return row
        if row['status'] != 'pending':
            raise StorageError(409, 'File cannot be reconciled')
        space, credentials = self.space(row['space_id'])
        if self.adapter_for(space).head(space, credentials, row['object_key']) != {'size': row['size'], 'sha256': row['sha256']}:
            raise StorageError(409, 'Object checksum does not match')
        with self.db() as db:
            db.execute("UPDATE files SET status='ready' WHERE id=? AND status='pending'", (identifier,))
            self.audit(db, actor, 'file.reconcile', identifier)
        return self.file(identifier)

    def directory(self, space_id, prefix, deleting, actor):
        prefix = prefix.strip('/') + '/'
        if len(prefix) > 240 or not re.fullmatch(r'[\w/-]+/', prefix) or '..' in prefix or '//' in prefix:
            raise StorageError(400, 'Invalid directory prefix')
        space, credentials = self.space(space_id)
        adapter = self.adapter_for(space)
        if deleting:
            listing = adapter.objects(space, credentials, prefix, '')
            if listing['directories'] or listing['nextMarker'] or any(item['objectKey'] != prefix for item in listing['objects']):
                raise StorageError(409, 'Directory is not empty')
            adapter.delete(space, credentials, prefix)
        else:
            adapter.put(space, credentials, prefix, b'', 'application/octet-stream')
        with self.db() as db:
            self.audit(db, actor, 'directory.delete' if deleting else 'directory.create', space_id + ':' + prefix)

    def file(self, identifier, owner=None):
        with self.db() as db:
            row = db.execute('SELECT * FROM files WHERE id=?' + (' AND owner=?' if owner else ''), (identifier, owner) if owner else (identifier,)).fetchone()
        if not row:
            raise StorageError(404, 'File not found')
        return dict(row)

    def download(self, identifier, owner=None):
        row = self.file(identifier, owner)
        if row['status'] != 'ready':
            raise StorageError(409, 'File unavailable')
        space, credentials = self.space(row['space_id'])
        return {**row, 'url': self.adapter_for(space).url(space, credentials, row['object_key'], row['name'])}

    def files(self, prefix='', space_id='', page=1):
        with self.db() as db:
            where = " WHERE (?='' OR space_id=?) AND substr(object_key,1,length(?))=?"
            args = (space_id, space_id, prefix, prefix)
            total = db.execute('SELECT count(*) FROM files' + where, args).fetchone()[0]
            rows = [dict(row) for row in db.execute('SELECT * FROM files' + where + ' ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET ?', (*args, (page - 1) * 50))]
        return {'items': rows, 'total': total, 'page': page, 'size': 50}

    def delete(self, identifier, actor, owner=None):
        row = self.file(identifier, owner)
        if row['status'] == 'deleted':
            return
        if row['status'] == 'pending':
            if (datetime.now(timezone.utc) - datetime.fromisoformat(row['created_at'])).total_seconds() < 300:
                raise StorageError(409, 'Upload is still in progress')
            with self.db() as db:
                db.execute("UPDATE files SET status='deleting' WHERE id=? AND status='pending'", (identifier,))
        with self.db() as db:
            changed = db.execute("UPDATE files SET status='deleting' WHERE id=? AND status IN ('ready','deleting')", (identifier,)).rowcount
        if not changed:
            raise StorageError(409, 'File is not ready for deletion')
        space, credentials = self.space(row['space_id'])
        self.adapter_for(space).delete(space, credentials, row['object_key'])
        with self.db() as db:
            db.execute("UPDATE files SET status='deleted' WHERE id=? AND status='deleting'", (identifier,))
            self.audit(db, actor, 'file.delete', identifier)


if __name__ == '__main__':
    import sys
    storage = Store(os.environ['STORAGE_DB_PATH'], os.environ['STORAGE_ENCRYPTION_KEY'])
    if sys.argv[1:] == ['init']:
        storage.init()
    elif sys.argv[1:] == ['migrate-credentials']:
        storage.migrate_credentials()
    elif sys.argv[1:] == ['migrate-rule-names']:
        storage.migrate_credentials()
        storage.migrate_rule_names()
    elif sys.argv[1:] == ['migrate-cloud-credentials']:
        storage.migrate_credentials()
        storage.migrate_rule_names()
        storage.migrate_cloud_credentials()
    elif sys.argv[1:] == ['migrate-local-disk']:
        storage.migrate_credentials()
        storage.migrate_rule_names()
        storage.migrate_cloud_credentials()
        storage.migrate_local_disk()
    elif len(sys.argv) == 3 and sys.argv[1] == 'seed-rules':
        storage.seed_rules(sys.argv[2])
    elif sys.argv[1:] == ['verify-cutover']:
        try:
            storage.verify_cutover()
        except StorageError as error:
            raise SystemExit(error.message) from None
        print('Storage rules and historical locations verified.')
    else:
        raise SystemExit('Usage: python store.py init|migrate-credentials|migrate-rule-names|migrate-cloud-credentials|migrate-local-disk|seed-rules SPACE|verify-cutover')
