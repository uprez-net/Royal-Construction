# syntax=docker/dockerfile:1.7
#
# Royal owner calls. On the Hermes server it runs without Docker (a systemd
# user service, see deploy/); this image is the same service for anywhere
# else, and CI builds it to prove it still builds. All state is in Royal's
# database, so the container needs no volume.
#
# Hermes must reach the API on PORT (loopback on the server). Publish only
# /telnyx/voice and /telnyx/stream to the internet; /v1 refuses any request
# that came through a proxy.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml prisma.config.ts ./
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8650
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml prisma.config.ts ./
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile --prod && pnpm store prune
COPY --from=build /app/dist ./dist
COPY assets ./assets
USER node
EXPOSE 8650
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8650)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# A call in progress is let finish on SIGTERM: give `docker stop` -t 1000.
STOPSIGNAL SIGTERM
CMD ["node", "--enable-source-maps", "dist/index.js"]
