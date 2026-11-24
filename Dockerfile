FROM node:26-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:26-alpine AS runtime

LABEL org.opencontainers.image.title="Nimbus"
LABEL org.opencontainers.image.description="Self-hosted screenshot and file sharing with a ShareX-compatible API"
LABEL org.opencontainers.image.source="https://github.com/DeadLaurin/nimbus"

ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app

RUN apk add --no-cache tini ffmpeg ghostscript
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/assets ./assets

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "scripts/start.mjs"]
