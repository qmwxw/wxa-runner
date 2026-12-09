# syntax=docker/dockerfile:1.7
# 微信官方 CI 执行器：只包含 Node + 官方 miniprogram-ci。
# 不包含管理后台、浏览器、数据库、消息队列或 Docker Socket。

FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV HUSKY=0
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @open-wxa/wxa-ci-runner build \
  && pnpm --filter @open-wxa/wxa-ci-runner deploy --prod --legacy /out

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV HOME=/tmp
ENV TMPDIR=/tmp
ENV CI_HOST=0.0.0.0
ENV CI_PORT=8310
ENV CI_TMP_DIR=/app/tmp
ENV CI_KEYS_DIR=/app/keys
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

RUN mkdir -p /app/tmp /app/keys /app/config \
  && chown 1000:1000 /app /app/tmp /app/keys /app/config \
  && chmod 700 /app/keys /app/tmp /app/config

WORKDIR /app
COPY --from=build --chown=1000:1000 /out /app

USER node
RUN test -r /app/dist/cli.js \
  && node --check /app/dist/cli.js \
  && node -e "require.resolve('miniprogram-ci'); require.resolve('/app/dist/cli.js')" \
  && ! (find /app -path /app/node_modules -prune -o \( -name '*.key' -o -name '.env' \) -print | grep -q .)

EXPOSE 8310
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8310/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/dist/cli.js"]
