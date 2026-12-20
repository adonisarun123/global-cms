# Production images for the CMS and the connector worker.
#   docker build --target cms    -t global-cms/cms .
#   docker build --target worker -t global-cms/worker .
# One image per role; both are built from the same workspace and lockfile.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/cms/package.json apps/cms/
COPY apps/worker/package.json apps/worker/
COPY packages/connectors/package.json packages/connectors/
COPY packages/delivery-client/package.json packages/delivery-client/
COPY examples/nextjs-site/package.json examples/nextjs-site/
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
ENV NODE_ENV=production
RUN npm run build:packages \
 && npm run build -w @gcms/worker \
 && npm run build -w @gcms/cms

# Runtime dependencies only, for the workspaces that run in production.
FROM deps AS prod-deps
RUN npm ci --no-audit --no-fund --omit=dev -w @gcms/cms -w @gcms/worker -w @gcms/connectors

FROM node:22-bookworm-slim AS runtime-base
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/connectors/package.json packages/connectors/
COPY --from=build /app/packages/connectors/dist packages/connectors/dist

FROM runtime-base AS cms
COPY --from=build /app/apps/cms/package.json apps/cms/
COPY --from=build /app/apps/cms/dist apps/cms/dist
COPY --from=build /app/apps/cms/public apps/cms/public
COPY --from=build /app/apps/cms/database apps/cms/database
COPY --from=build /app/apps/cms/favicon.png apps/cms/
COPY --from=build /app/apps/cms/tsconfig.json apps/cms/
RUN mkdir -p apps/cms/public/uploads && chown -R node:node apps/cms/public/uploads
WORKDIR /app/apps/cms
USER node
EXPOSE 1337
# Strapi's built-in liveness endpoint answers 204 once the server is up.
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||1337)+'/_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "/app/node_modules/@strapi/strapi/bin/strapi.js", "start"]

FROM runtime-base AS worker
COPY --from=build /app/apps/worker/package.json apps/worker/
COPY --from=build /app/apps/worker/dist apps/worker/dist
WORKDIR /app/apps/worker
USER node
EXPOSE 9464
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WORKER_HTTP_PORT||9464)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
