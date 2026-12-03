FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/ ./src/
COPY migrations/ ./migrations/
USER node
ENV NODE_ENV=production
ENV GATEWAY_CONFIG_FILE=/app/config/gateway.config.json
ENV GATEWAY_SECRETS_FILE=/app/runtime/gateway.secrets.json
EXPOSE 8080
CMD ["node", "src/index.ts"]
