ARG PYTHON_IMAGE=python:3.12-slim-bookworm
FROM ${PYTHON_IMAGE}

ARG APT_MIRROR=""
ARG PIP_INDEX_URL=""
ARG PIP_TRUSTED_HOST=""

RUN if [ -n "$APT_MIRROR" ] && [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s/deb.debian.org/${APT_MIRROR}/g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
    fontconfig \
    fonts-noto-cjk \
    fonts-arphic-uming \
    fonts-wqy-microhei \
    fonts-liberation \
    util-linux \
    libcap2-bin \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -g 1000 sandboxctl && useradd -u 1000 -g 1000 -M -s /usr/sbin/nologin sandboxctl \
    && chown root:sandboxctl /usr/bin/setpriv \
    && chmod 0750 /usr/bin/setpriv \
    && setcap cap_setuid,cap_setgid+ep /usr/bin/setpriv

WORKDIR /app
COPY requirements.txt .
RUN if [ -n "$PIP_INDEX_URL" ] && [ -n "$PIP_TRUSTED_HOST" ]; then \
        pip install --no-cache-dir -i "$PIP_INDEX_URL" --trusted-host "$PIP_TRUSTED_HOST" -r requirements.txt; \
    elif [ -n "$PIP_INDEX_URL" ]; then \
        pip install --no-cache-dir -i "$PIP_INDEX_URL" -r requirements.txt; \
    else \
        pip install --no-cache-dir -r requirements.txt; \
    fi
COPY lyraform.py app.py sandbox_runner.py sandbox_workspace.py result_spool.py sandbox_transfer.py ./
RUN install -d -m 0700 -o 1000 -g 1000 /var/lib/sandbox-results
RUN mkdir -p /app/fonts && python3 -c "from fontTools.ttLib import TTFont; TTFont('/usr/share/fonts/truetype/arphic/uming.ttc', fontNumber=0).save('/app/fonts/serif-cjk.ttf'); TTFont('/usr/share/fonts/truetype/wqy/wqy-microhei.ttc', fontNumber=0).save('/app/fonts/sans-cjk.ttf')" \
    && chmod 0555 /app /app/fonts /app/app.py /app/sandbox_runner.py && chmod 0444 /app/fonts/*.ttf

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp \
    SANDBOX_REQUIRE_SETPRIV=1

# Run supervisor as UID 1000; compose grants only SETUID/SETGID so each sandbox
# execution drops to a distinct unprivileged UID (60001..60004) with zero capabilities.
USER 1000:1000
EXPOSE 8080
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log", "--workers", "1", "--timeout-keep-alive", "5"]
