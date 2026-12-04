# SupportFlow AI images. NOTE: written to the Dockerfile spec but NOT built on the dev server (Docker is not installed there).
# Build:  docker build -f deploy/Dockerfile --target server  -t supportflow-server .
#         docker build -f deploy/Dockerfile --target web     -t supportflow-web .
#         docker build -f deploy/Dockerfile --target migrate -t supportflow-migrate .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/integrations/package.json packages/integrations/
RUN npm ci
COPY . .
RUN npm run db:generate && npm run build:server && npm run build -w @supportflow/web

# Migrations: needs the Prisma CLI (a dev dependency), so it keeps the full install. Run once per release, before starting the server.
FROM build AS migrate
CMD ["npm", "run", "db:deploy"]

# API + worker (same image, different command). Production dependencies only; compiled JS, no tsx.
FROM node:22-bookworm-slim AS server
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/integrations/package.json packages/integrations/
RUN npm ci --omit=dev -w @supportflow/api -w @supportflow/worker --include-workspace-root=false
COPY --from=build /app/dist ./dist
USER node
# API:    node dist/api/server.mjs     Worker: node dist/worker/worker.mjs
CMD ["node", "dist/api/server.mjs"]

FROM node:22-bookworm-slim AS web
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app
USER node
WORKDIR /app/apps/web
CMD ["npx", "next", "start", "-p", "3100", "-H", "0.0.0.0"]
