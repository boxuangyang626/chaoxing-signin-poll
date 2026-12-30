# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@8.15.9 --activate

COPY package.json pnpm-lock.yaml tsconfig.json ./
COPY src ./src
COPY test ./test
COPY types ./types
COPY scripts ./scripts

RUN pnpm install --frozen-lockfile && pnpm build

FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV CHAOXING_DATA_DIR=/app/data

RUN corepack enable && corepack prepare pnpm@8.15.9 --activate \
  && mkdir -p /app/data \
  && chown -R node:node /app

COPY --chown=node:node package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY --from=builder --chown=node:node /app/build ./build

USER node

EXPOSE 5055

CMD ["node", "build/main.js"]
