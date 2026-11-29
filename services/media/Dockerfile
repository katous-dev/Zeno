# syntax=docker/dockerfile:1

FROM rust:1.85-bookworm AS builder
WORKDIR /app

COPY Cargo.toml Cargo.lock ./
COPY .cargo ./.cargo

# Pre-build dependencies in a separate layer before copying crate sources.
RUN mkdir -p src \
  && printf 'pub fn _stub() {}\n' > src/lib.rs \
  && printf 'fn main() {}\n' > src/main.rs \
  && cargo build --release --locked \
  && rm -rf src

COPY src ./src
COPY tests ./tests

RUN touch src/lib.rs src/main.rs \
  && cargo build --release --locked

FROM debian:bookworm-slim AS runner

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
  && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 --system zeno \
  && useradd --uid 10001 --gid 10001 --system --no-create-home --shell /usr/sbin/nologin zeno \
  && mkdir -p /var/cache/zeno-media /var/lib/zeno-media-tmp \
  && chown -R 10001:10001 /var/cache/zeno-media /var/lib/zeno-media-tmp

COPY --from=builder /app/target/release/zeno-media /usr/local/bin/zeno-media

USER 10001:10001
EXPOSE 8080

CMD ["zeno-media", "--mode", "gateway"]
