"""Single-process internal render endpoint. Run behind an authenticated TLS proxy."""
import hmac
import json
import os
import tempfile
import threading
from pathlib import Path

from flask import Flask, Response, request
from film import render

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024
slot = threading.BoundedSemaphore(1)


@app.post("/v1/movie")
def movie():
    token = os.getenv("STORYBOOK_SERVICE_TOKEN", "")
    supplied = request.headers.get("x-dinqor-service-token", "")
    if not token or not hmac.compare_digest(token.encode(), supplied.encode()):
        return Response(status=403)
    if not request.is_json:
        return Response(status=415)
    if not slot.acquire(blocking=False):
        return Response(status=503, headers={"Retry-After":"30"})
    try:
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "movie.mp4"
            render(json.loads(request.get_data()), dest)
            if dest.stat().st_size > 20 * 1024 * 1024:
                return Response(status=413)
            return Response(dest.read_bytes(), mimetype="video/mp4", headers={"Cache-Control":"private, no-store"})
    except (TypeError, ValueError):
        return Response(status=422)
    finally:
        slot.release()


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=8796, debug=False)
