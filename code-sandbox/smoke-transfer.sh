set -eu
export CODE_SANDBOX_TOKEN=$(python -c 'import secrets;print(secrets.token_hex(24))')
export SANDBOX_RESULT_DIR=/var/lib/sandbox-results SANDBOX_TRANSFER_ENABLED=1 PYTHONPATH=/tmp:/app
python -m unittest -v test_transfer
python -m uvicorn app:app --port 8080 --no-access-log &
pid=$!
trap 'kill "$pid"' EXIT
SMOKE_DIRECT=1 python spool_gallery_smoke.py
python spool_gallery_smoke.py
