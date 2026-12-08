# Multi-stage React/Vite SPA built on Node 22 LTS and served by unprivileged Nginx (non-root UID 101)
# Rules: R-INF-02, R-INF-05, R-SEC-13, R-SEC-14, R-SEC-23, ADR-07

FROM node:26-alpine AS build
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --prefer-offline --no-audit --no-fund --fetch-retries=5 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=15000
COPY frontend/ ./
RUN npm run build

FROM nginxinc/nginx-unprivileged:alpine-slim AS runtime
USER root
RUN apk upgrade --no-cache
USER 101
COPY infra/nginx/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build --chown=101:101 /app/dist /usr/share/nginx/html

EXPOSE 8080 8443

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 || exit 1
