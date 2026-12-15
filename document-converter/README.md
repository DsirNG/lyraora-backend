# Word PDF preview service

Private, self-hosted LibreOffice conversion. No Alibaba IMM subscription or storage vendor dependency. The Agent Worker checks attachment ownership, reads original bytes using its storage port, and sends bytes to this service. The browser receives an authenticated PDF and keeps Word original downloads separate.

## Deploy

On a Linux Docker host, copy this directory and configure a random `DOCUMENT_CONVERTER_TOKEN` in its private `.env` file. Run `docker compose -p dinqor-document up -d --build`. The container exposes no host port, runs unprivileged with a read-only filesystem, and has no outbound network. Connect your Nginx container to its internal network using `docker network connect dinqor-document_converter <nginx-container>`. Keep this network attachment in your proxy's deployment configuration so it survives proxy recreation. Do not attach host document directories. Keep one process per cache volume. If Docker Hub is unreachable, the build argument `PYTHON_IMAGE=public.ecr.aws/docker/library/python:3.12-slim-bookworm` selects the public mirror.

Configure an HTTPS reverse proxy for this dedicated service. Example Nginx location:

```nginx
location / {
    client_max_body_size 20m;
    client_body_timeout 30s;
    proxy_read_timeout 100s;
    proxy_send_timeout 100s;
    proxy_pass http://document-converter:8080;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header X-Document-Format $http_x_document_format;
}
```

Set the Agent runtime settings `DOCUMENT_CONVERTER_URL` to the HTTPS origin (no path/query), and `DOCUMENT_CONVERTER_TOKEN` to the same secret. The token stays server-side. Deploy the Agent and Gateway route manifest before the frontend. Check health and authenticated conversion before enabling the frontend in production.

The image supplies Noto CJK and Liberation fonts. Exact Word/WPS fidelity depends on font availability and document features; validate representative documents on Linux. Mount only appropriately licensed extra fonts read-only at `/usr/local/share/fonts/custom`; rebuild the image with `fc-cache -f` if needed. Increment `DOCUMENT_CACHE_VERSION` after changing fonts, engine or conversion options.

## Limits and lifecycle

DOC/DOCX only; input/PDF 20 MiB each; expanded DOCX 100 MiB; one conversion at a time; engine timeout 60 seconds. Busy callers receive 429 and can retry manually. Source and engine profiles are deleted after every attempt. Disposable PDF cache uses content hashes, expires after seven days and prunes to 1 GiB on requests. The cache volume contains private documents: restrict host access and remove the volume when decommissioning. Conversion has no per-call vendor charge; host CPU, memory, disk and traffic still cost resources.

## Verify

Install requirements plus `httpx` in a test environment, then `python -m unittest test_converter test_http`. A real DOCX conversion must also be inspected before deployment. Docker execution and target font validation are separate from mocked tests.
