# syntax=docker/dockerfile:1
# One image runs everything: the control plane (UI + API) and each bundled service (selected by SERVICE / command).

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --include=dev --no-audit --no-fund
COPY server server
COPY web web
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules node_modules
COPY --from=build --chown=node:node /app/server/package.json server/
COPY --from=build --chown=node:node /app/server/dist server/dist
COPY --from=build --chown=node:node /app/web/dist web/dist
# writable dir (kept in an anonymous volume across restarts) for the crash-downtime marker
RUN mkdir /crash && chown node:node /crash
USER node
EXPOSE 8080
# Default: control plane serving the UI. docker-compose overrides the command for the four services.
CMD ["node", "--max-old-space-size=256", "server/dist/server.js"]
