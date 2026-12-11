# Regime 1 determinism: pinned runtime + lockfile; the same image runs the app and the gates.
FROM node:24.14.0-bookworm-slim AS deps
WORKDIR /repo
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM deps AS app
COPY . .
ENV HOST=0.0.0.0 PORT=4000 ACQUIRER_PORT=4100 DB_PATH=/data/app.db TRACE_DIR=/repo/.logs/runs
RUN mkdir -p /data /repo/.logs/runs && chown -R node:node /data /repo/.logs
USER node
EXPOSE 4000
HEALTHCHECK --interval=5s --timeout=3s --retries=10 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "app/main.ts"]

FROM deps AS verify
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/* \
  && npx playwright install --with-deps chromium
COPY . .
CMD ["sh", "-c", "npm run verify:layer1 && npm test && npm run verify:runtime && npm run reinforce && npm run review"]
