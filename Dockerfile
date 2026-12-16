# syntax=docker/dockerfile:1

# --- Stage 1: frontend ------------------------------------------------------
# Vite output is embedded into the Rust binary in stage 2.
FROM node:22-bookworm-slim AS web

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY assets ./assets
COPY public ./public
RUN npm run build

# --- Stage 2: Rust release build -------------------------------------------
FROM rust:1.100-bookworm AS builder

RUN apt-get update \
  && apt-get install -y --no-install-recommends pkg-config libssl-dev clang \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY backend ./backend
COPY --from=web /app/dist ./dist

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/backend/target \
    cargo build --manifest-path backend/Cargo.toml --release --locked \
  && cp backend/target/release/nimbus /usr/local/bin/nimbus

# --- Stage 3: runtime -------------------------------------------------------
FROM debian:bookworm-slim AS runtime

ARG INSTALL_MEDIA_TOOLS=1

LABEL org.opencontainers.image.title="Nimbus"
LABEL org.opencontainers.image.description="Self-hosted screenshot and file sharing with a ShareX-compatible API"
LABEL org.opencontainers.image.source="https://github.com/DeadLaurin/nimbus"

ENV PORT=3000 \
    DATA_DIR=/data \
    NIMBUS_LOG_LEVEL=info

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl tini \
  && if [ "$INSTALL_MEDIA_TOOLS" = "1" ]; then \
       apt-get install -y --no-install-recommends ffmpeg ghostscript; \
     fi \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin nimbus \
  && mkdir -p /data /app \
  && chown -R nimbus:nimbus /data /app

COPY --from=builder /usr/local/bin/nimbus /usr/local/bin/nimbus

WORKDIR /app
USER nimbus

EXPOSE 3000
VOLUME ["/data"]

# The frontend is embedded in the binary, so the image contains no Node runtime.
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["nimbus", "serve"]
