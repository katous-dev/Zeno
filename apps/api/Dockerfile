# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

FROM base AS pruner
RUN npm install -g turbo@2.11.13
WORKDIR /app
COPY . .
RUN turbo prune @rustfs-cloud/api --docker

FROM base AS builder
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
COPY --from=pruner /app/tsconfig.base.json ./tsconfig.base.json
RUN pnpm turbo run build --filter=@rustfs-cloud/api
RUN pnpm --filter=@rustfs-cloud/api --prod deploy --legacy /prod/api \
  && cp -R /app/apps/api/src/infrastructure/database/migrations /prod/api/dist/infrastructure/database/migrations

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000

COPY --from=builder --chown=node:node /prod/api ./

USER node
EXPOSE 4000

CMD ["node", "dist/main.js"]
