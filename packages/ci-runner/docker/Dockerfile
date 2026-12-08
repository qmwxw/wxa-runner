# syntax=docker/dockerfile:1.7
# wechat-ci-runner：腾讯云上的微信官方 CI 执行器。
# 只运行 Node + 官方 miniprogram-ci；不包含浏览器、数据库或 Docker Socket。
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/ci-runner/package.json packages/ci-runner/
COPY packages/cli/package.json packages/cli/
COPY packages/compiler/package.json packages/compiler/
COPY packages/console/package.json packages/console/
COPY packages/core/package.json packages/core/
COPY packages/extractor/package.json packages/extractor/
COPY packages/mcp/package.json packages/mcp/
COPY packages/playwright/package.json packages/playwright/
COPY packages/viewer/package.json packages/viewer/
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY packages/ci-runner ./packages/ci-runner
RUN pnpm --filter @open-wxa/wxa-ci-runner build

FROM deps AS prod-deps
RUN CI=true pnpm prune --prod --ignore-scripts

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV HOME=/tmp
ENV TMPDIR=/tmp
ENV CI_HOST=0.0.0.0
ENV CI_PORT=8310
ENV CI_DATA_DIR=/opt/wechat-ci-runner/data
ENV CI_KEYS_DIR=/opt/wechat-ci-runner/keys
ENV CI_JOBS_DIR=/opt/wechat-ci-runner/jobs
ENV CI_LOGS_DIR=/opt/wechat-ci-runner/logs
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# 运行目录由宿主卷覆盖；镜像内先准备好非 root 可写目录
RUN mkdir -p /opt/wechat-ci-runner/data /opt/wechat-ci-runner/jobs /opt/wechat-ci-runner/logs /opt/wechat-ci-runner/keys \
  && chown -R 1000:1000 /opt/wechat-ci-runner /tmp \
  && chmod 700 /opt/wechat-ci-runner/keys

WORKDIR /app
COPY --from=deps /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/packages/ci-runner ./packages/ci-runner

RUN chown -R 1000:1000 /app && chmod -R u+rX /app

USER node
# 构建时验证入口、运行时依赖与镜像里没有私钥/Token
RUN test -r /app/packages/ci-runner/dist/cli.js \
  && node --check /app/packages/ci-runner/dist/cli.js \
  && node -e "require.resolve('miniprogram-ci'); require.resolve('/app/packages/ci-runner/dist/cli.js')" \
  && ! (find /app/packages/ci-runner -path '*/node_modules' -prune -o \( -name '*.key' -o -name '.env' \) -print | grep -q .)

EXPOSE 8310
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8310/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/packages/ci-runner/dist/cli.js"]
