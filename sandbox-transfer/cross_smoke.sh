set -euo pipefail
work=$(mktemp -d /tmp/dinqor-isolated.XXXXXXXX)
cd "$work"
tar xf -
chmod 444 *.py
id=$(basename "$work")
trap 'docker volume rm "$id-in" "$id-out" >/dev/null' EXIT
for side in in out; do docker volume create "$id-$side" >/dev/null; done
base=(--rm -i --read-only --network none --cap-drop ALL --memory 512m --pids-limit 128 --tmpfs /tmp:mode=1777,size=192m,nosuid,nodev --group-add 33030 -e SANDBOX_TRANSFER_ENABLED=1 -v "$work/cross_smoke.py:/app/cross_smoke.py:ro")
docker run "${base[@]}" --user 0 --cap-add CHOWN --cap-add FOWNER --cap-add FSETID -v "$id-in:/exchange/in" -v "$id-out:/exchange/out" dinqor-storage:direct-rc1 sh -ec 'chown 10001:33030 /exchange/in; chown 1000:33030 /exchange/out; chmod 2750 /exchange/in /exchange/out'
storage() {
 docker run "${base[@]}" -v "$id-in:/exchange/in" -v "$id-out:/exchange/out:ro" -v "$work/enable_sandbox_zip.py:/app/enable_sandbox_zip.py:ro" dinqor-storage:direct-rc1 python cross_smoke.py "$1"
}
storage stage </dev/null >inputs.json
wc -c inputs.json
docker run "${base[@]}" --cap-add SETUID --cap-add SETGID --tmpfs /var/lib/sandbox-results:uid=1000,gid=1000,mode=0700,size=64m -e SANDBOX_RESULT_DIR=/var/lib/sandbox-results -v "$id-in:/exchange/in:ro" -v "$id-out:/exchange/out" -v "$work/spool_gallery_smoke.py:/app/spool_gallery_smoke.py:ro" dinqor-sandbox:direct-rc1 sh -ec 'export CODE_SANDBOX_TOKEN=$(python -c "import secrets;print(secrets.token_hex(32))"); python -m uvicorn app:app --port 8080 --no-access-log >&2 & python cross_smoke.py execute' <inputs.json >result.json
wc -c result.json
storage import <result.json
