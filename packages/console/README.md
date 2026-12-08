# @open-wxa/wxa-console

`miniprogram-preview` 多项目预览/调试管理后台（private，不发布到 npm）。

- Node 端：Express + 每个项目一个 worker 进程；`src/projects/ProjectManager.ts` 管项目/端口/进程，`src/browser/BrowserHub.ts` 复用公共 browser-hub。
- 前端：Vue 3 + Element Plus，源码在 `web/`，构建到 `dist/web`。
- 使用说明和 API：`../../docs/console.md`；Docker 部署：`../../docker/README.md`。

```bash
# 从仓库根目录
pnpm --filter @open-wxa/wxa-console build
WXA_CONSOLE_WORKSPACE=/projects WXA_CONSOLE_DATA_DIR=./.wxa-console \
WXA_CDP_URL=http://192.168.48.2:9222 WXA_CDP_HOST=192.168.48.3 \
node packages/console/dist/cli.js
```

`project-worker.js` 由 `ProjectRuntime` 用 `child_process.fork` 启动，一个项目一个进程；停止/重启只会回收该进程和端口，不影响公共浏览器。