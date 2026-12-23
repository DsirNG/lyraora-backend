FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg espeak-ng fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py voice.py film.py ./
USER 65534
CMD ["gunicorn","--bind","0.0.0.0:8796","--workers","1","--threads","2","--timeout","160","server:app"]
