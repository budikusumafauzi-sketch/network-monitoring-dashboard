# Multi-stage Node 22 LTS Alpine image serving api (`server.js`) and worker (`worker.js`)
# Rules: R-INF-02, R-INF-04, R-SEC-23, R-REL-08, R-REL-09, ADR-01, ADR-11

FROM node:25-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
# Strip install-time-only node-tar (pulled solely by bcrypt@5 -> @mapbox/node-pre-gyp; bcrypt@5 retained per R-GOV-05)
# and npm's hidden .package-lock.json cache after verifying native bcrypt loads cleanly.
RUN --mount=type=cache,target=/root/.npm \
  npm ci --omit=dev --prefer-offline --no-audit --no-fund --maxsockets=3 --fetch-retries=5 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=15000 \
  && find /app/node_modules -type d -name tar -exec rm -rf {} + \
  && rm -f /app/node_modules/.package-lock.json \
  && node -e "const b=require('bcrypt'); if (!b.compareSync('ok', b.hashSync('ok', 4))) process.exit(1)"

FROM node:25-alpine AS runtime
RUN apk upgrade --no-cache && apk add --no-cache iputils tini \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
            /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
            /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json .sequelizerc server.js worker.js collector.js app.js ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node seeders ./seeders
COPY --chown=node:node src ./src

# Pre-create writable mountpoint for cold archive volume in worker
RUN mkdir -p /app/archive && chown -R node:node /app/archive

USER node
EXPOSE 5000

HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5000) + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--max-old-space-size=384", "--require", "./src/platform/otel.js", "server.js"]
