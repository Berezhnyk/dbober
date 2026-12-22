# DBober: one image with the API, the klymbak agent and the built web UI.
FROM node:22-slim AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY apps apps
RUN pnpm --filter web build \
 && pnpm --filter server deploy --legacy --prod /out/server \
 && cp -r apps/web/dist /out/web
# DuckDB's delta, httpfs and azure extensions for Delta Lake connections, for this image's platform
# (checksums verified), so nothing is downloaded at run time.
RUN node apps/server/scripts/fetch-duckdb-extensions.ts --dir /out/server/duckdb-extensions

FROM node:22-slim
# DuckDB calls run on Node's worker threads (UV_THREADPOOL_SIZE), 4 by default.
ENV NODE_ENV=production \
    UV_THREADPOOL_SIZE=16 \
    PORT=8080 \
    DBOBER_DATA_DIR=/data \
    DBOBER_IN_DOCKER=1 \
    DBOBER_WEB_DIST=/app/web
WORKDIR /app/server
COPY --from=build /out/server /app/server
COPY --from=build /out/web /app/web
# Sample project files for the compose demo (scripts/seed-demo-project.ts), and a small Delta lake.
COPY demo/projects /app/demo/projects
COPY demo/delta/shop /app/demo/delta/shop
# Local Delta lakes are read from folders mounted under /lake (and the demo lake).
ENV DBOBER_DELTA_LOCAL_ROOTS=/lake,/app/demo/delta
RUN mkdir -p /data /lake && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
