# syntax=docker/dockerfile:1

# 1. Build the web UI.
FROM node:22-alpine AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY frontend/ ./
RUN npm run build

# 2. prime-agent, the agent harness the planner and tutor run in (Prime Intellect, MIT), from its own installer at
#    the version the dashboard is tested with. The installer checks the download against the release's checksums.
#    To try another: docker compose build --build-arg PRIME_AGENT_VERSION=x.y.z
FROM python:3.13-slim AS prime-agent
ARG PRIME_AGENT_VERSION=0.10.8
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 3 https://app.primeintellect.ai/prime-agent/install.sh -o /tmp/install.sh \
 && PRIME_AGENT_VERSION="$PRIME_AGENT_VERSION" PRIME_AGENT_RUST_PREFIX=/opt/prime-agent sh /tmp/install.sh </dev/null \
 && test "$(/opt/prime-agent/bin/prime-agent --version)" = "$PRIME_AGENT_VERSION" \
 && chmod -R a+rX /opt/prime-agent

# 3. The Python app: the API and the built UI, and the agent runner (the agent service).
FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_ROOT_USER_ACTION=ignore
# tzdata for local times in the agent's shell; ripgrep for searching the course library.
RUN apt-get update && apt-get install -y --no-install-recommends tzdata ripgrep && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The dependencies first, so a change to the code doesn't install them again. uv: prime-agent builds its Python
# kernel with it.
COPY backend/pyproject.toml ./
RUN mkdir app && touch app/__init__.py \
 && pip install . uv && pip uninstall -y school-dashboard \
 && rm -rf app build ./*.egg-info
COPY backend/app ./app
COPY --from=web /web/dist ./static
COPY --from=prime-agent /opt/prime-agent /opt/prime-agent
COPY --chmod=755 docker/run-as-owner docker/prime-agent /usr/local/bin/

# The image's own user, for a /data that's a Docker volume; with ./data mounted, both services run as its owner.
RUN useradd --system --uid 10001 app && mkdir /data /config && chown app:app /data

ENV CONFIG_PATH=/config/config.yaml \
    DATA_DIR=/data \
    STATIC_DIR=/app/static \
    HOST=0.0.0.0 \
    PORT=8000 \
    HOME=/tmp \
    PRIME_AGENT_BIN=/opt/prime-agent/bin/prime-agent \
    SCHOOL_DOCKER=1
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=2m --start-interval=2s \
  CMD ["python", "-c", "import os, urllib.request as u; u.urlopen('http://127.0.0.1:%s/api/meta?healthcheck' % os.environ.get('PORT', '8000'), timeout=4)"]
ENTRYPOINT ["run-as-owner"]
# The dashboard on /config/config.yaml, or the demo while there's none (backend/app/serve.py).
CMD ["python", "-m", "app.serve"]
