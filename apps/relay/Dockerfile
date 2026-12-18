# SocialOrbit live relay: MediaMTX (RTMP ingest) + ffmpeg (one forwarder per destination) + the relay control process.
# Build from the REPOSITORY ROOT:   docker build -f apps/relay/Dockerfile -t socialorbit-relay .
FROM bluenviron/mediamtx:1 AS mtx

FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=mtx /mediamtx /usr/local/bin/mediamtx
WORKDIR /app
COPY packages/core/src ./packages/core/src
COPY apps/relay ./apps/relay
# The relay is plain TypeScript run directly by Node (type stripping); there is nothing to install or build.
RUN echo '{"type":"module"}' > package.json \
 && useradd --system --uid 10001 relay \
 && chown -R relay /app
USER relay
ENV NODE_ENV=production PORT=8080
# 1935: RTMP ingest (public).  8080: control API (put it behind HTTPS).  8081 and 9997 are loopback only.
EXPOSE 1935 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","apps/relay/src/main.ts"]
