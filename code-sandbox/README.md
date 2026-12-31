# Python code sandbox service

Private, network-isolated Python execution service for DinQorAI Agent document, PDF, spreadsheet, chart, and image processing. The Agent Worker verifies attachment ownership in D1, reads original bytes from storage, sends bounded bytes to this service, feeds any `/work/inspect` preview images back into the model's visual loop, and uploads `/work/output` deliverables to Alibaba OSS.

## Drafts within a single Agent run

An authenticated execute request may carry the internal `x-sandbox-workspace` header. The Worker derives its 64-character hexadecimal value from the user, conversation and run. The script receives only a new directory path in `SANDBOX_WORKSPACE_DIR`. It can list, edit and reopen drafts there. Check that the variable and the file still exist before reading. Write verified deliverables to `SANDBOX_OUTPUT_DIR` and visual previews to `SANDBOX_INSPECT_DIR`.

The supervisor snapshots at most 16 regular files totaling 8 MiB in memory. Subdirectories, links and special files invalidate a snapshot. A nonzero Python exit can preserve drafts for repair. A timeout cannot replace the prior snapshot. Concurrent updates use the first accepted revision and report conflicts on stderr. The shared cache holds at most 32 MiB and 128 runs, with a 15-minute idle expiry. Eviction, a different replica or a restart can lose drafts. Scripts still start in fresh processes and requests without the header keep the original behavior.

## Deploy on `dxd`

Copy this directory to your Linux Docker host, configure a random `CODE_SANDBOX_TOKEN` in `.env`, and start the internal container:

```bash
docker compose -p dinqor-sandbox up -d --build
```

The container exposes no host port, runs with a read-only root filesystem, has `internal: true` networking (zero outbound internet access), scrubs `CODE_SANDBOX_TOKEN` from process environment at boot, and drops each execution slot to a distinct unprivileged UID (`60001..60004`) with empty capability sets and `PR_SET_NO_NEW_PRIVS`.

Attach your reverse proxy container to the internal network:

```bash
docker network connect dinqor-sandbox_sandbox <nginx-container>
```

Configure an HTTPS reverse proxy location (can share the internal container gateway domain alongside `/v1/convert` and `/v1/render`):

```nginx
location = /v1/sandbox/info {
    limit_except GET { deny all; }
    proxy_pass http://code-sandbox:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_connect_timeout 5s;
    proxy_read_timeout 15s;
    access_log off;
}
location = /v1/sandbox/execute {
    limit_except POST { deny all; }
    client_max_body_size 36m;
    proxy_pass http://code-sandbox:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_connect_timeout 5s;
    proxy_read_timeout 75s;
    proxy_send_timeout 75s;
    access_log off;
}
```

In the DinQorAI Admin Console (`Services -> code-sandbox`), configure `CODE_SANDBOX_URL` (HTTPS origin only) and `CODE_SANDBOX_TOKEN`, then run the one-click sandbox verification test.

## Verify locally

```bash
python -m unittest test_sandbox test_http
```

## Interrupted output transfers

`SANDBOX_RESULT_DIR` enables a private output spool for the single supervisor. Use a dedicated writable volume owned by UID 1000, mode 0700, separate from the 192 MiB execution tmpfs. Never mount it in user workspaces or share it between supervisor replicas. The worker derives the lookup key from the user, conversation, turn and original invocation. It is not a credential; the existing service authorization is required on every read.

* Only successful runs with actual output files are stored. The spool excludes input mounts, script, console output and inspection images. Outputs themselves can contain sensitive user content.
* The single-supervisor limit is 64 entries and 256 MiB of serialized results; entries expire after 15 minutes. Reads check expiry, a background sweep runs every minute and startup removes stale or interrupted writes. If the volume is full or unavailable, the normal execution response still works but is not recoverable through the spool.
* Reads are POSTs on the existing `/v1/sandbox/execute` route with an empty JSON object, `X-Sandbox-Result-Mode: read` and `X-Sandbox-Result-Key`. No script is resubmitted. Preserve these request headers and the result key response header at the proxy. No new public route is required.
* Before any upload, D1 conditionally marks the RUNNING invocation as upload-started while the current worker still owns the active turn. A lost receipt after this point remains ambiguous and is not automatically uploaded again. Never clear this marker to force a retry.
* `python -m unittest test_result_spool` checks retention and failure behavior. `spool_smoke.py` is an explicit container-local smoke test with a synthetic text file; run only in a test container or during a coordinated rollout, not as an automatic health probe.
