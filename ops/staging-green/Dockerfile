# Build from the repository root. The only build inputs are a revision and a public UI asset.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
WORKDIR /app

FROM base AS build
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY package.json pnpm-lock.yaml ./
RUN corepack pnpm --version | grep -Fx 10.4.1 && \
    corepack pnpm install --frozen-lockfile --ignore-scripts --fetch-retries=2
COPY client ./client
COPY server ./server
COPY shared ./shared
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY tsconfig.json vite.config.ts ./
ARG VITE_PAYMENT_QR_IMAGE_URL
RUN --network=none test -n "$VITE_PAYMENT_QR_IMAGE_URL" && NODE_ENV=production corepack pnpm run build && \
    test -s dist/index.js && test -s dist/migrate.mjs && test -s dist/public/index.html
RUN --network=none corepack pnpm install --offline --prod --frozen-lockfile --ignore-scripts

FROM base AS green
ARG GREEN_SHA
RUN --network=none printf '%s' "$GREEN_SHA" | grep -Eq '^[0-9a-f]{40}$' && \
    test "${#GREEN_SHA}" = 40 && printf '%s' "$GREEN_SHA" > /app/green.revision
LABEL org.opencontainers.image.revision="$GREEN_SHA" org.opencontainers.image.title="ipenovel-staging-green"
ENV NODE_ENV=production HOME=/root PORT=3000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/drizzle ./drizzle
COPY --from=build /app/scripts/lib/databaseIdentity.mjs ./scripts/lib/databaseIdentity.mjs
COPY ops/staging-green/preflight.mjs ./ops/staging-green/preflight.mjs
RUN --network=none node --check ops/staging-green/preflight.mjs && \
    node -e "require('node:sqlite');require('mysql2/promise');require('express')"
STOPSIGNAL SIGTERM
ENTRYPOINT ["node","--import","/app/ops/staging-green/preflight.mjs"]
CMD ["dist/index.js"]
