FROM node:22-bookworm-slim AS dependencies
WORKDIR /app/server
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv git curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./
COPY server/scripts/patch-subagents.mjs ./scripts/patch-subagents.mjs
RUN npm ci
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /uvx /usr/local/bin/

FROM dependencies AS runtime
WORKDIR /app
COPY --chown=node:node server/ ./server/
COPY --chown=node:node web/src/lib/ ./web/src/lib/
COPY --chown=node:node env-file.mjs ./env-file.mjs
RUN chown -R node:node /app/server \
    && mkdir -p /data /home/node/.cache /tmp/kady \
    && chown -R node:node /data /home/node/.cache /tmp/kady
USER node
ENV NODE_ENV=production
ENV KADY_HOST=0.0.0.0
ENV KADY_PORT=8000
ENV KADY_PROJECTS_ROOT=/data/projects
ENV KADY_PI_AGENT_DIR=/data/pi-agent
ENV KADY_ENV_FILE=/data/config/.env
ENV KADY_SKILLS_CACHE_DIR=/data/skills-cache
ENV UV_CACHE_DIR=/home/node/.cache/uv
ENV TMPDIR=/tmp/kady
WORKDIR /app/server
EXPOSE 8000
CMD ["sh", "-c", "node scripts/patch-subagents.mjs && exec npm start"]
