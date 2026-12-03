FROM node:22-bookworm-slim AS dependencies
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --ignore-scripts

FROM dependencies AS build
WORKDIR /app
COPY server/package.json ./server/package.json
COPY --chown=node:node web/ ./web/
ENV NEXT_PUBLIC_ADK_API_URL=/api/kady
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build --prefix web

FROM node:22-bookworm-slim AS runtime
WORKDIR /app/web
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_PUBLIC_ADK_API_URL=/api/kady
ENV KADY_FRONTEND_HOST=0.0.0.0
ENV KADY_FRONTEND_PORT=3000
COPY --from=dependencies --chown=node:node /app/web/node_modules ./node_modules
COPY --from=build --chown=node:node /app/web/.next ./.next
COPY --from=build --chown=node:node /app/web/public ./public
COPY --from=build --chown=node:node /app/web/server.mjs ./server.mjs
COPY --from=build --chown=node:node /app/web/next.config.ts ./next.config.ts
COPY --from=build --chown=node:node /app/web/package.json ./package.json
COPY --from=build --chown=node:node /app/server/package.json /app/server/package.json
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
