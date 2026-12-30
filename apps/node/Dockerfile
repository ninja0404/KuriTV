FROM node:24-slim AS web-builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages ./packages
COPY apps/vite.shared.ts ./apps/vite.shared.ts
COPY apps/web ./apps/web
COPY apps/desktop/package.json ./apps/desktop/package.json
RUN npm ci && npm run build:web

FROM rust:1-slim-bookworm AS node-builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY apps/node ./apps/node
COPY apps/desktop/src-tauri/Cargo.toml ./apps/desktop/src-tauri/Cargo.toml
COPY apps/desktop/src-tauri/src/main.rs ./apps/desktop/src-tauri/src/main.rs
RUN cargo build --release -p kuritv-node --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY --from=node-builder /app/target/release/kuritv-node /usr/local/bin/kuritv-node
COPY --from=web-builder /app/apps/web/dist /srv/web
ENV PORT=8787
ENV KURITV_STATIC_DIR=/srv/web
EXPOSE 8787
CMD ["kuritv-node"]
