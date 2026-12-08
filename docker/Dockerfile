# syntax=docker/dockerfile:1.7
# miniprogram-preview：多项目微信小程序预览/调试管理后台。
# 运行镜像不包含 Chromium；浏览器通过 browser-hub 的 CDP 按需连接。
# 平台固定 linux/amd64：miniprogram-compiler 只提供 Linux x86-64 编译器。

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# 构建和运行都不下载 Chromium
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /app

FROM base AS deps
# 只复制清单，依赖层可以复用
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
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
COPY . .
RUN pnpm build

# 运行时只需要生产依赖；构建工具、Vue 等 devDependencies 不进入镜像
FROM deps AS prod-deps
RUN CI=true pnpm prune --prod --ignore-scripts

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV HOME=/data/home
ENV TMPDIR=/tmp/wxa-console
ENV WXA_CONSOLE_DATA_DIR=/data
ENV WXA_CONSOLE_WORKSPACE=/workspace
ENV WXA_CONSOLE_PORT=3300
ENV WXA_CONSOLE_HOST=0.0.0.0
ENV WXA_CONSOLE_PROJECT_HOST=0.0.0.0
ENV WXA_VENDOR_DIR=/baselib
# 不下载浏览器；playwright 只用于连接 browser-hub
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

RUN mkdir -p /data /data/home /tmp/wxa-console /baselib \
  && chown -R 1000:1000 /data /data/home /tmp/wxa-console

WORKDIR /app
COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
# 固定回归场景由 MCP/管理后台读取
COPY --from=build /app/tests/regression ./tests/regression

# 微信基础库是腾讯版权代码，不打进镜像；由用户通过合法来源挂载到 /baselib。
# miniprogram-compiler 是 MIT，可以保留。
RUN rm -rf node_modules/.pnpm/@open-wxa+wxa-baselib* \
  && find node_modules packages -type l -lname '*wxa-baselib*' -delete 2>/dev/null || true

# 运行时根文件系统只读：提前给 miniprogram-compiler 的 Linux 编译器加可执行权限，
# 避免启动项目时 chmod 失败
RUN find node_modules/.pnpm -path '*miniprogram-compiler*/bin/linux/*' -type f -exec chmod +x {} \;

# 确保非 root 运行用户可以读取所有构建产物及依赖
RUN chown -R 1000:1000 /app \
  && chmod -R u+rX /app

USER node

# 构建时验证运行入口及前端产物
RUN test -r /app/packages/console/dist/cli.js \
  && test -r /app/packages/console/dist/project-worker.js \
  && test -r /app/packages/console/dist/web/index.html \
  && node --check /app/packages/console/dist/cli.js
EXPOSE 3300
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3300/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "packages/console/dist/cli.js"]