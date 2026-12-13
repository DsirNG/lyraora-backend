ARG PYTHON_IMAGE=python:3.12-slim
FROM ${PYTHON_IMAGE} AS base
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --uid 10001 --create-home storage && mkdir /data && chown storage /data
COPY app.py store.py sandbox_exchange.py schema.sql ./
USER 10001
EXPOSE 8080
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]

# Opt-in target only. Supply the sibling code-sandbox directory as a named
# BuildKit context; never widen the default context to the repository root.
FROM base AS transfer
COPY --from=sandbox_source /sandbox_transfer.py /app/sandbox_transfer.py
RUN python -B -c "import sandbox_exchange"

FROM base AS standalone
