# syntax=docker/dockerfile:1
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    AI_WORLD_DATABASE=/var/lib/origin/world.sqlite3 \
    OLLAMA_AUTO_START=false

WORKDIR /app
COPY requirements.txt ./
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m pip install --disable-pip-version-check -r requirements.txt

RUN useradd --uid 10001 --user-group --no-create-home origin \
    && install -d -o origin -g origin /var/lib/origin
COPY backend/app ./backend/app

USER origin
EXPOSE 9000
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=8s --start-period=15s --retries=3 \
    CMD ["python", "-c", "from urllib.request import urlopen; urlopen('http://127.0.0.1:9000/api/health', timeout=6).close()"]

CMD ["python", "-m", "uvicorn", "app.main:app", "--app-dir", "backend", "--host", "0.0.0.0", "--port", "9000", "--workers", "1", "--timeout-graceful-shutdown", "30"]
