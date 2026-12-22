import base64
import hashlib
import json
import os
import tempfile
import unittest
from unittest.mock import patch
import httpx

from fastapi.testclient import TestClient
import app
from store import LEGACY_PURPOSES, Store, StorageError


class VisionPreviewTest(unittest.TestCase):
    def test_bounded_copy(self):
        import io
        from PIL import Image
        raw = io.BytesIO()
        Image.new('RGBA', (2736, 1536), (0, 0, 0, 0)).save(raw, 'PNG')
        with Image.open(io.BytesIO(app.vision_preview(raw.getvalue()))) as result:
            self.assertEqual(result.format, 'JPEG')
            self.assertEqual(result.size, (1600, 898))
            self.assertEqual(result.getpixel((0, 0)), (255, 255, 255))
        with self.assertRaises(StorageError):
            app.vision_preview(b'broken')


class FakeOss:
    def __init__(self):
        self.data = {}
        self.fail_head = False
        self.puts = 0

    def put(self, space, credentials, key, data, content_type):
        self.puts += 1
        self.data[(space['id'], key)] = bytes(data)

    def head(self, space, credentials, key):
        if self.fail_head:
            raise RuntimeError('secret upstream failure')
        data = self.data[(space['id'], key)]
        return {'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}

    def delete(self, space, credentials, key):
        self.data.pop((space['id'], key), None)

    def url(self, space, credentials, key, name):
        return 'https://example.invalid/' + key

    def inline_url(self, space, credentials, key, ttl):
        return 'https://example.invalid/' + key

    def read_object(self, space, credentials, key, limit):
        data = self.data.get((space['id'], key))
        if data is None:
            return None
        if len(data) > limit:
            raise StorageError(413, 'Too large')
        return data, 'application/octet-stream'

    def objects(self, *args):
        return {'directories': ['old/'], 'objects': [], 'nextMarker': None}


class StorageTests(unittest.TestCase):
    def test_cutover_rejects_a_legacy_space_pointing_at_the_wrong_bucket(self):
        self.store.seed_rules('test')
        locations = {purpose: [{'space': 'test', 'bucket': 'test-bucket', 'prefix': purpose}]
                     for purpose in LEGACY_PURPOSES}
        with patch.dict(os.environ, {'STORAGE_LEGACY_LOCATIONS': json.dumps(locations)}):
            self.store.verify_cutover()
        locations['blog.media'][0]['bucket'] = 'wrong-bucket'
        with patch.dict(os.environ, {'STORAGE_LEGACY_LOCATIONS': json.dumps(locations)}):
            with self.assertRaisesRegex(StorageError, 'Historical bucket does not match space: blog.media'):
                self.store.verify_cutover()

    def test_migrated_uploads_follow_rules_and_historical_keys_keep_original_location(self):
        self.store.seed_rules('test')
        self.store.seed_rules('test')
        self.assertEqual(10, len(self.store.list('rules')))
        self.oss.data['test', 'article-content/posts/42/old.md'] = b'old'
        locations = {'blog.article': [{'space': 'test', 'bucket': 'test-bucket', 'prefix': 'article-content'}]}
        with patch.dict(os.environ, {'STORAGE_LEGACY_LOCATIONS': json.dumps(locations)}):
            path = '/v1/objects/blog.article'
            headers = {**self.service, 'content-type': 'text/markdown'}
            first = self.client.put(path, params={'key': 'posts/42/new.md'}, headers=headers, content=b'first')
            self.assertEqual(200, first.status_code, first.text)
            old_object = first.json()['data']
            self.store.save_rule('blog.article', {**self.rule, 'prefix': 'new-root/{owner}', 'extensions': ['md']}, '1')
            second = self.client.put(path, params={'key': 'posts/42/next.md'}, headers=headers, content=b'next')
            self.assertTrue(second.json()['data']['object_key'].startswith('new-root/42/'))
            for key, contents in [('posts/42/old.md', b'old'), ('posts/42/new.md', b'first')]:
                read = self.client.get(path, params={'key': key}, headers=self.service)
                self.assertEqual(contents, read.content)
            self.assertEqual(200, self.client.delete(path, params={'key': 'posts/42/new.md'}, headers=self.service).status_code)
            self.assertNotIn(('test', old_object['object_key']), self.oss.data)
            self.assertIn(('test', 'article-content/posts/42/old.md'), self.oss.data)

    def test_generated_image_can_be_resolved_through_media_proxy(self):
        self.store.seed_rules('test')
        key = '42/2026/12/generated.png'
        headers = {**self.service, 'content-type': 'image/png'}
        made = self.client.put('/v1/objects/agent.image', params={'key': key}, headers=headers, content=b'png')
        self.assertEqual(200, made.status_code, made.text)
        reply = self.client.get('/v1/objects/blog.media', params={'key': key, 'operation': 'url'}, headers=self.service)
        self.assertIn('photos/agent/42/', reply.json()['data']['url'])
        self.assertEqual(401, self.client.get('/v1/objects/blog.media', params={'key': key}).status_code)

    def test_cloud_profiles_are_write_only_and_revisions_guard_rotation(self):
        root = '/v1/admin/cloud-credentials'
        draft = {'name': 'Phone RAM', 'revision': 0, 'is_default': False,
                 'credentials': {'accessKeyId': 'phone-id', 'accessKeySecret': 'phone-secret'}}
        self.assertEqual(200, self.client.put(root + '/phone', headers=self.admin, json=draft).status_code)
        self.assertEqual(409, self.client.put(root + '/phone', headers=self.admin, json=draft).status_code)
        listed = self.client.get(root, headers=self.admin)
        self.assertNotIn('phone-id', listed.text)
        self.assertNotIn('phone-secret', listed.text)
        row = listed.json()['data']['records'][0]
        self.assertEqual(1, row['revision'])
        self.assertEqual(200, self.client.put(root + '/phone', headers=self.admin, json={
            'name': 'Renamed', 'revision': 1, 'is_default': False}).status_code)
        with self.store.db() as db:
            encrypted = db.execute("SELECT ciphertext FROM credential_profiles WHERE id='phone'").fetchone()[0]
        self.assertNotIn('phone-secret', encrypted)
        self.assertEqual('phone-secret', self.store.decrypt(encrypted)['accessKeySecret'])
        self.assertEqual(409, self.client.delete(root + '/phone?revision=1', headers=self.admin).status_code)
        self.assertEqual(200, self.client.delete(root + '/phone?revision=2', headers=self.admin).status_code)

    def test_cloud_binding_is_scoped_authenticated_and_blocks_delete(self):
        root = '/v1/admin/cloud-credentials'
        self.store.save_cloud_credential('phone', {'name': 'Phone', 'revision': 0, 'is_default': False,
            'credentials': {'accessKeyId': 'phone-id', 'accessKeySecret': 'phone-secret'}}, '1')
        payload = {'credential_id': 'phone', 'revision': 0}
        self.assertEqual(401, self.client.put(root + '/phone-binding', headers=self.service, json=payload).status_code)
        self.assertEqual(200, self.client.put(root + '/phone-binding', headers=self.admin, json=payload).status_code)
        self.assertEqual(409, self.client.put(root + '/phone-binding', headers=self.admin, json=payload).status_code)
        self.assertEqual(409, self.client.delete(root + '/phone?revision=1', headers=self.admin).status_code)
        self.assertEqual(401, self.client.get('/v1/service-credentials/phone-login').status_code)
        resolved = self.client.get('/v1/service-credentials/phone-login', headers=self.service)
        self.assertEqual('phone-secret', resolved.json()['data']['accessKeySecret'])
        self.assertEqual('private, no-store', resolved.headers['cache-control'])
        self.assertEqual(404, self.client.get('/v1/service-credentials/phone', headers=self.service).status_code)

    def test_import_keeps_space_credentials_identical_and_is_repeatable(self):
        previous = self.store.space('test')[1]
        self.assertEqual({'imported': 1}, self.store.import_inline_credentials('1'))
        self.assertEqual(previous, self.store.space('test')[1])
        self.assertEqual({'imported': 0}, self.store.import_inline_credentials('1'))
        row = self.store.cloud_credentials()['records'][0]
        self.assertEqual('test', row['usages'][0]['id'])
        with self.assertRaises(StorageError) as caught:
            self.store.remove_cloud_credential(row['id'], row['revision'], '1')
        self.assertEqual(409, caught.exception.status)

    def test_phone_import_requires_admin_token_and_never_merges_or_overwrites(self):
        path = '/v1/service-credentials/phone-login'
        keys = {'accessKeyId': 'phone-id', 'accessKeySecret': 'phone-secret'}
        self.assertIsNone(self.store.resolve_phone_credential())
        self.assertEqual(401, self.client.post(path, headers={**self.service, 'x-admin-user-id': '1'}, json=keys).status_code)
        self.assertEqual(200, self.client.post(path, headers=self.admin, json=keys).status_code)
        self.assertEqual(409, self.client.post(path, headers=self.admin, json=keys).status_code)
        self.assertEqual(keys, self.store.resolve_phone_credential())
        self.assertNotIn('phone-secret', self.client.get('/v1/admin/cloud-credentials', headers=self.admin).text)

    def test_cloud_migration_preserves_existing_profiles_and_is_explicit(self):
        self.store.save_credential_profile('original', {'name': 'Original', 'is_default': True,
            'credentials': {'accessKeyId': 'original-id', 'accessKeySecret': 'original-secret'}}, '1')
        with self.store.db() as db:
            db.execute('DROP TABLE credential_bindings')
            db.execute('ALTER TABLE credential_profiles DROP COLUMN revision')
            db.execute('ALTER TABLE spaces DROP COLUMN provider')
            db.execute('PRAGMA user_version=3')
        self.assertEqual(503, self.client.get('/health').status_code)
        self.store.migrate_cloud_credentials()
        self.store.migrate_cloud_credentials()
        self.store.migrate_local_disk()
        self.store.migrate_local_disk()
        self.assertEqual(200, self.client.get('/health').status_code)
        self.assertEqual('original', self.store.cloud_credentials()['records'][0]['id'])
        with self.store.db() as db:
            encrypted = db.execute("SELECT ciphertext FROM credential_profiles WHERE id='original'").fetchone()[0]
        self.assertEqual('original-secret', self.store.decrypt(encrypted)['accessKeySecret'])

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.oss = FakeOss()
        self.store = Store(
            self.temp.name + '/storage.db',
            base64.b64encode(b'x' * 32).decode(),
            self.oss,
            local_root=self.temp.name + '/local-spaces',
        )
        self.store.init()
        self.space = {'name': 'Test', 'region': 'cn-beijing', 'bucket': 'test-bucket',
            'endpoint': 'https://oss-cn-beijing.aliyuncs.com', 'download_endpoint': 'https://oss-cn-beijing.aliyuncs.com',
            'credentials': {'accessKeyId': 'test-access-key', 'accessKeySecret': 'test-secret'}}
        self.store.save_space('test', self.space, '1')
        self.rule = {'space_id': 'test', 'prefix': 'documents/{owner}/{yyyy}/{mm}', 'max_bytes': 1024,
                     'extensions': ['pdf'], 'enabled': True}
        for purpose in ('agent.document', 'agent.attachment'):
            self.store.save_rule(purpose, self.rule, '1')
        self.env = patch.dict(os.environ, {'STORAGE_ADMIN_TOKEN': 'a' * 32, 'STORAGE_SERVICE_TOKEN': 's' * 32})
        self.env.start()
        self.mock_store = patch.object(app, 'store', return_value=self.store)
        self.mock_store.start()
        self.client = TestClient(app.app)
        self.admin = {'authorization': 'Bearer ' + 'a' * 32, 'x-admin-user-id': '1'}
        self.service = {'authorization': 'Bearer ' + 's' * 32, 'x-owner': '42'}

    def tearDown(self):
        self.client.close()
        self.mock_store.stop()
        self.env.stop()
        self.temp.cleanup()

    def upload(self, key='request-1', data=b'%PDF-example'):
        return self.store.upload('42', 'agent.document', key, 'example.pdf', 'application/pdf', data)

    def test_credentials_encrypted_and_redacted_rotation_preserves_bucket(self):
        rows = self.store.list('spaces')
        self.assertNotIn('credentials', rows[0])
        with self.store.db() as db:
            value = db.execute('SELECT credentials FROM spaces').fetchone()[0]
        self.assertNotIn('test-secret', value)
        self.assertEqual(self.store.decrypt(value), self.space['credentials'])
        self.store.save_space('test', {**self.space, 'credentials': None}, '1')
        self.assertEqual(self.store.space('test')[1]['accessKeySecret'], 'test-secret')
        with self.assertRaises(StorageError):
            self.store.save_space('test', {**self.space, 'bucket': 'another-bucket'}, '1')

    def test_rules_only_change_new_files_and_idempotent_upload(self):
        first = self.upload()
        self.store.save_rule('agent.document', {**self.rule, 'prefix': 'new/{owner}'}, '1')
        repeated = self.upload()
        second = self.upload('request-2')
        self.assertEqual(first['id'], repeated['id'])
        self.assertEqual(self.oss.puts, 2)
        self.assertTrue(self.store.file(first['id'])['object_key'].startswith('documents/42/'))
        self.assertTrue(second['object_key'].startswith('new/42/'))
        with self.assertRaises(StorageError) as error:
            self.upload(data=b'different')
        self.assertEqual(error.exception.status, 409)

    def test_default_rotation_switches_only_spaces_following_default(self):
        for identifier in ('one', 'two'):
            response = self.client.put('/v1/admin/credentials/' + identifier, headers=self.admin, json={
                'name': identifier, 'is_default': True,
                'credentials': {'accessKeyId': 'id-' + identifier, 'accessKeySecret': 'secret-' + identifier},
            })
            self.assertEqual(response.status_code, 200)
        space = {**self.space, 'credentials': None}
        self.store.save_space('fixed', {**space, 'credential_id': 'one'}, '1')
        self.store.save_space('following', {**space, 'credential_id': None}, '1')
        self.assertEqual(self.store.space('fixed')[1]['accessKeyId'], 'id-one')
        self.assertEqual(self.store.space('following')[1]['accessKeyId'], 'id-two')
        self.assertEqual(self.store.space('test')[1]['accessKeyId'], 'test-access-key')
        response = self.client.get('/v1/admin/credentials', headers=self.admin)
        self.assertEqual(response.json()['data'], [
            {'id': 'two', 'name': 'two', 'is_default': 1},
            {'id': 'one', 'name': 'one', 'is_default': 0},
        ])

    def test_auth_and_ownership_are_enforced(self):
        self.assertEqual(self.client.get('/v1/admin/spaces').status_code, 401)
        self.assertEqual(self.client.get('/v1/admin/spaces', headers=self.service).status_code, 401)
        self.assertEqual(self.client.get('/v1/admin/spaces', headers={**self.admin, 'x-admin-user-id': ''}).status_code, 403)
        row = self.upload()
        self.assertEqual(self.client.get('/v1/files/' + row['id'], headers={**self.service, 'x-owner': '43'}).status_code, 404)
        self.assertEqual(self.client.get('/v1/files/' + row['id'], headers=self.service).status_code, 200)
        response = self.client.get('/v1/admin/spaces', headers=self.admin)
        self.assertNotIn('test-secret', response.text)

    def test_validation_endpoint_traversal_size_extension_and_disabled_rule(self):
        for endpoint in ['http://127.0.0.1', 'https://oss-cn-beijing.aliyuncs.com.evil.test', 'https://oss-cn-beijing.aliyuncs.com/path']:
            with self.assertRaises(StorageError):
                self.store.save_space('test', {**self.space, 'endpoint': endpoint}, '1')
        with self.assertRaises(StorageError):
            self.store.save_rule('agent.document', {**self.rule, 'prefix': '../evil'}, '1')
        with self.assertRaises(StorageError):
            self.store.upload('42', 'agent.document', 'invalid', '../file.pdf', 'application/pdf', b'data')
        with self.assertRaises(StorageError):
            self.upload(data=b'x' * 1025)
        with self.assertRaises(StorageError):
            self.store.upload('42', 'agent.document', 'invalid', 'file.exe', 'application/octet-stream', b'data')
        self.store.save_rule('agent.document', {**self.rule, 'enabled': False}, '1')
        with self.assertRaises(StorageError):
            self.upload()

    def test_failure_retains_pending_and_reconcile_verifies_checksum(self):
        self.oss.fail_head = True
        with self.assertRaises(RuntimeError):
            self.upload()
        row = self.store.files()['items'][0]
        self.assertEqual(row['status'], 'pending')
        self.assertEqual(self.client.post('/v1/admin/files/' + row['id'] + '/reconcile', headers=self.admin).status_code, 503)
        self.oss.fail_head = False
        self.store.reconcile(row['id'], '1')
        self.assertEqual(self.store.download(row['id'], '42')['status'], 'ready')
        self.store.delete(row['id'], '1')
        self.store.delete(row['id'], '1')
        self.assertEqual(self.store.file(row['id'])['status'], 'deleted')
        self.assertFalse(self.oss.data)

    def test_upload_http_and_real_status_error_contract(self):
        response = self.client.post('/v1/files', content=b'data', headers={**self.service,
            'x-file-name': 'test.pdf', 'content-type': 'application/pdf', 'idempotency-key': 'upload-test'})
        self.assertEqual(response.status_code, 200, response.text)
        response = self.client.post('/v1/files', content=b'data', headers={**self.service,
            'x-file-name': 'test.exe', 'content-type': 'application/octet-stream', 'idempotency-key': 'upload-invalid'})
        self.assertEqual(response.status_code, 415)
        self.assertEqual(response.json()['code'], 415)

    def test_domestic_document_generation_uploads_locally_and_returns_metadata_only(self):
        original = httpx.AsyncClient
        seen = []
        def convert(request):
            seen.append(request)
            return httpx.Response(200, content=b'%PDF-domestic-document')
        def client(**kwargs):
            return original(**kwargs, transport=httpx.MockTransport(convert))
        with patch.dict(os.environ, {'DOCUMENT_CONVERTER_URL': 'http://document-converter:8080', 'DOCUMENT_CONVERTER_TOKEN': 'private'}), patch.object(app.httpx, 'AsyncClient', client):
            response = self.client.post('/v1/documents', headers={**self.service, 'idempotency-key': 'document-1'},
                json={'owner': '42', 'name': 'example.pdf', 'format': 'pdf', 'content': '# Test'})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(str(seen[0].url), 'http://document-converter:8080/v1/generate')
        self.assertEqual(response.json()['data']['status'], 'ready')
        self.assertNotIn('%PDF-', response.text)
        self.assertEqual(list(self.oss.data.values()), [b'%PDF-domestic-document'])

    def test_empty_directory_removal_never_deletes_contained_files(self):
        self.store.directory('test', 'new/folder', False, '1')
        self.assertIn(('test', 'new/folder/'), self.oss.data)
        with self.assertRaises(StorageError):
            self.store.directory('test', 'new/folder', True, '1')
        self.assertIn(('test', 'new/folder/'), self.oss.data)
        with patch.object(self.oss, 'objects', return_value={'directories': [], 'objects': [{'objectKey': 'new/folder/'}], 'nextMarker': None}):
            self.store.directory('test', 'new/folder', True, '1')
        self.assertNotIn(('test', 'new/folder/'), self.oss.data)

    def test_unknown_routes_and_schema_errors_use_real_status_contract(self):
        response = self.client.get('/does-not-exist')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()['code'], 404)
        response = self.client.put('/v1/admin/rules/agent.document', headers=self.admin, json={'extensions': 'pdf'})
        self.assertEqual(response.status_code, 400)

    def test_slot_queue_waits_for_available_slot_and_times_out_with_429(self):
        import asyncio
        self.store.seed_rules('test')
        headers = {**self.service, 'content-type': 'image/png'}

        async def exercise_queue():
            gate = asyncio.Semaphore(1)
            await gate.acquire()
            transport = httpx.ASGITransport(app=app.app)
            async with httpx.AsyncClient(transport=transport, base_url='http://testserver') as async_client:
                with patch.object(app, 'slots', gate), patch.dict(os.environ, {'STORAGE_SLOT_WAIT_SECONDS': '0.05'}):
                    busy = await async_client.put('/v1/objects/agent.image', params={'key': '42/2026/12/busy.png'}, headers=headers, content=b'png')
                    self.assertEqual(busy.status_code, 429)
                    self.assertEqual(busy.json()['code'], 429)

                with patch.object(app, 'slots', gate), patch.dict(os.environ, {'STORAGE_SLOT_WAIT_SECONDS': '2'}):
                    async def release_soon():
                        await asyncio.sleep(0.05)
                        gate.release()
                    releaser = asyncio.create_task(release_soon())
                    queued = await async_client.put('/v1/objects/agent.image', params={'key': '42/2026/12/queued.png'}, headers=headers, content=b'png')
                    await releaser
                    self.assertEqual(queued.status_code, 200, queued.text)

        asyncio.run(exercise_queue())

    def test_local_disk_space_upload_read_signed_url_and_delete(self):
        # Create local_disk space without any OSS credentials.
        local_payload = {
            'provider': 'local_disk',
            'name': 'DXD Local Disk',
            'region': 'local',
            'bucket': 'dxd-media',
            'download_endpoint': 'https://api-ppt.dsircity.top',
        }
        created = self.client.put('/v1/admin/spaces/local-dxd', headers=self.admin, json=local_payload)
        self.assertEqual(200, created.status_code, created.text)
        spaces = self.client.get('/v1/admin/spaces', headers=self.admin).json()['data']
        local_space = next(s for s in spaces if s['id'] == 'local-dxd')
        self.assertEqual('local_disk', local_space['provider'])
        self.assertTrue(local_space['hasCredentials'])
        self.assertEqual('local', local_space['credentialSource'])
        self.assertEqual(200, self.client.post('/v1/admin/spaces/local-dxd/test', headers=self.admin).status_code)

        # Point agent.image rule to local-dxd while keeping existing OSS space intact.
        self.store.seed_rules('test')
        self.store.save_rule('agent.image', {
            'space_id': 'local-dxd',
            'prefix': 'photos/agent/{owner}/{yyyy}/{mm}',
            'max_bytes': 20 * 1024 * 1024,
            'extensions': ['png', 'jpg', 'webp', 'gif'],
            'enabled': True,
        }, '1')

        png_bytes = b'\x89PNG\r\n\x1a\nlocal-disk-image'
        key = '42/2026/12/local-test.png'
        put_res = self.client.put(
            '/v1/objects/agent.image',
            params={'key': key},
            headers={**self.service, 'content-type': 'image/png'},
            content=png_bytes,
        )
        self.assertEqual(200, put_res.status_code, put_res.text)
        self.assertEqual('local-dxd', put_res.json()['data']['space_id'])
        # Must not hit OSS adapter at all.
        self.assertEqual(0, self.oss.puts)

        # Read directly via internal object read endpoint.
        read_res = self.client.get('/v1/objects/blog.media', params={'key': key}, headers=self.service)
        self.assertEqual(200, read_res.status_code)
        self.assertEqual(png_bytes, read_res.content)

        # Resolve signed URL and fetch via public /v1/local-media/ endpoint (no bearer token).
        url_res = self.client.get('/v1/objects/blog.media', params={'key': key, 'operation': 'url'}, headers=self.service)
        self.assertEqual(200, url_res.status_code)
        signed_url = url_res.json()['data']['url']
        self.assertTrue(signed_url.startswith('https://api-ppt.dsircity.top/v1/local-media/local-dxd/'))
        path_and_query = signed_url[len('https://api-ppt.dsircity.top'):]
        media_res = self.client.get(path_and_query)
        self.assertEqual(200, media_res.status_code, media_res.text)
        self.assertEqual(png_bytes, media_res.content)
        self.assertEqual('image/png', media_res.headers['content-type'])
        self.assertIn('public', media_res.headers['cache-control'])

        # Tampered signature or expired URL must be rejected with 403.
        self.assertEqual(403, self.client.get(path_and_query + '0').status_code)
        self.assertEqual(403, self.client.get('/v1/local-media/local-dxd/photos/agent/42/x.png?exp=1&sig=deadbeef').status_code)

        # Directory listing works on local disk space.
        listing = self.client.get('/v1/admin/spaces/local-dxd/objects', headers=self.admin).json()['data']
        self.assertEqual(['photos/'], listing['directories'])

        # Delete removes the physical file from disk.
        self.assertEqual(200, self.client.delete('/v1/objects/agent.image', params={'key': key}, headers=self.service).status_code)
        self.assertEqual(404, self.client.get(path_and_query).status_code)


if __name__ == '__main__':
    unittest.main()
