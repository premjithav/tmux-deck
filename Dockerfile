FROM ubuntu:26.04 AS builder

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends nodejs npm python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
# Install pinned dependencies without running arbitrary lifecycle scripts,
# then explicitly rebuild only node-pty's native addon.
RUN if [ -f package-lock.json ]; then \
      npm ci --ignore-scripts && npm rebuild node-pty; \
    else \
      npm install --ignore-scripts && npm rebuild node-pty; \
    fi

COPY tsconfig.json tsconfig.web.json ./
COPY scripts ./scripts
COPY server ./server
COPY web ./web
COPY tests ./tests

RUN npm run build

FROM ubuntu:26.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends nodejs npm tmux iproute2 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r tmuxdeck \
    && useradd -r -g tmuxdeck -d /home/tmuxdeck -s /usr/sbin/nologin tmuxdeck

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/package-lock.json* ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/web ./web
COPY config.example.yaml ./config.example.yaml
COPY tests ./tests

RUN mkdir -p /app/data && chown -R tmuxdeck:tmuxdeck /app

USER tmuxdeck
ENV NODE_ENV=production
ENV SHELL=/bin/sh
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8

EXPOSE 3000
CMD ["node", "dist/server/index.js"]
