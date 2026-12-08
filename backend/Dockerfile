# Multi-stage Node 22 LTS Alpine image serving api (`server.js`) and worker (`worker.js`)
# Rules: R-INF-02, R-INF-04, R-SEC-23, R-REL-08, R-REL-09, ADR-01, ADR-11

FROM node:22-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime
RUN apk add --no-cache iputils tini
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json .sequelizerc server.js worker.js app.js ./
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
CMD ["node", "--max-old-space-size=384", "server.js"]
