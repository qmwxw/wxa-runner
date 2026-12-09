---
description: miniprogram-preview 多项目预览与调试管理后台：Docker 部署、项目发现、启动/停止、手机模拟器、日志、网络、Mock、截图和智能体 API。
---

# 预览与调试管理后台

`miniprogram-preview` 是 wxa-runner 的多项目管理后台。一个容器里可以同时运行多个小程序项目，每个项目是一个独立的开发服务器进程；浏览器预览、日志、网络请求和截图通过公共 browser-hub 完成，管理后台本身不安装 Chromium。

## 启动

```bash
# 本机开发
pnpm --filter @open-wxa/wxa-console build
WXA_CONSOLE_WORKSPACE=/projects WXA_CONSOLE_DATA_DIR=./.wxa-console \
WXA_CDP_URL=http://192.168.48.2:9222 WXA_CDP_HOST=192.168.48.3 \
node packages/console/dist/cli.js
# → http://localhost:3300/

# Docker
cp docker/.env.example docker/.env
docker compose -f docker/docker-compose.yml up -d --build
```

默认端口 **3300**。挂载和网络约定：

| 宿主机 | 容器 | 说明 |
| --- | --- | --- |
| `${WORKSPACE_DIR}` | `/workspace` | 小程序项目根目录，**只读** |
| `${BASELIB_DIR}` | `/baselib` | 微信开发者工具下载的 `*.wxvpkg`，**只读**；不打进镜像 |
| `miniprogram-preview-data` | `/data` | 项目配置、setup 覆盖文件、基础库解包缓存 |
| `browser-hub-net` | 同名网络 | 用于解析并访问公共 browser-hub |

> 微信基础库是腾讯版权代码，镜像不包含它。用 `BASELIB_DIR` 指向你合法获得的开发者工具基础库目录。

## 功能

- **项目总览首页**：直接展示所有已添加/自动发现的小程序项目，每张卡片有名称、图标、运行状态、编译状态、在线预览、启动/停止/重启、测试报告、微信二维码、上传开发版和配置入口。点击「在线预览」会自动启动项目并进入手机模拟器。
- **项目发现/添加**：扫描工作区里的 `project.config.json`，自动解析 `miniprogramRoot`；也可以手动填写项目路径。
- **独立运行**：每个项目一个子进程、一个端口；停止/重启不会影响其他项目，子进程异常退出会退避重启（最多 3 次）。
- **手机模拟器**：预览页直接嵌入该项目自己的 wxa-runner 宿主页面，保留手机外壳、屏幕缩放、页面路由和热更新。
- **设备尺寸**：内置 iPhone X / SE / 14 Pro Max、Android、iPad 预设；切换后重启项目并重新加载预览。
- **编译状态**：首轮编译、热更新、编译失败和错误信息都会出现在项目卡片、日志和页面提示里。开启 `project.config.json` 的 `useCompilerPlugins: ["typescript"]` 时，`.ts` 会编译成同名 `.js` 模块加载；关闭插件时不处理 `.ts`。
- **控制台/网络**：连接公共 browser-hub 后，为当前项目创建**独立 browser context**，查看 console、pageerror 和网络请求；关闭调解只会关闭本任务的 context，不会关闭公共浏览器或其他标签页。
- **Mock/Setup**：在后台编辑 setup，保存在数据目录 `/data/setups/<id>.js`，不写入只读工作区；保存后自动重启。支持 `storage`、`mock`、`network.routes` 和 `cloud`（本地 CloudBase mock）。
- **截图**：通过 browser-hub 截图，支持按当前路由和全页截图。
- **固定回归测试**：`tests/regression/*.json` 场景由 Playwright 驱动，报告和截图保存在 `/data/reports`；智能体也可以通过 MCP 运行。
- **微信官方 CI**：用 `miniprogram-ci` 生成预览二维码、上传开发版本；默认 dry-run，真实调用需要私钥和显式确认。
- **智能体 API / MCP**：所有页面操作都有 REST 接口；`miniprogram-devops` MCP 封装同一套接口，见 [MCP](./mcp.md)。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WXA_CONSOLE_HOST` | `0.0.0.0` | 后台监听地址 |
| `WXA_CONSOLE_PORT` | `3300` | 后台端口 |
| `WXA_CONSOLE_WORKSPACE` | `/workspace` 或当前目录 | 工作区根目录，冒号分隔多个 |
| `WXA_CONSOLE_DATA_DIR` | `/data` 或 `./.wxa-console` | 配置和缓存目录 |
| `WXA_CONSOLE_BASELIB_CACHE` | `<data>/cache/baselib` | 基础库解包缓存 |
| `WXA_CONSOLE_PROJECT_HOST` | `0.0.0.0` | 各项目开发服务器的监听地址 |
| `WXA_CONSOLE_PUBLIC_HOST` | 请求 Host（compose 默认 `10.0.0.248`） | 生成预览地址时使用的主机名/IP；用于让返回的预览链接是 NAS 地址而非 Docker 内网地址 |
| `WXA_CONSOLE_PORT_RANGE` | `3400-3419` | 项目端口分配范围，需与 Docker 发布的预览端口段一致 |
| `WXA_CONSOLE_SCENARIO_DIR` | `tests/regression` | 固定回归测试场景目录 |
| `WXA_TLS_CERT_FILE` | 空 | 可选：后台和项目使用 HTTPS 的证书；受信任证书才能启用 Service Worker |
| `WXA_TLS_KEY_FILE` | 空 | 可选：HTTPS 私钥 |
| `WXA_PROJECT_PROTOCOL` | 有 TLS 时 `https` | 调试会话访问项目用的协议 |
| `WXA_WECHAT_KEY_DIR` | `<data>/wechat/keys` | 本地模式（`WXA_WECHAT_CI_MODE=local`）的上传私钥目录，按 `<appid>.key` 命名 |
| `WXA_WECHAT_CI_MODE` | `local` | `local`：NAS 本机 miniprogram-ci；`remote`：打包后交给腾讯云 `wechat-ci-runner` |
| `WXA_WECHAT_CI_ENABLE` | 空 | 设为 `1` 才允许真实 CI；仍需工作台确认和一次性授权 |
| `WXA_WECHAT_CI_REMOTE_URL` | 空 | 远程执行器地址，只走 Tailscale，例如 `http://100.97.35.0:8310` |
| `WXA_WECHAT_CI_REMOTE_TOKEN` | 空 | 与腾讯云 `CI_RUNNER_TOKEN` 一致；不会返回前端/MCP |
| `WXA_WECHAT_CI_ALLOWED_APPIDS` | 空 | 旧版真实操作 AppID 白名单，逗号分隔；启用自动同步后仅作为首次批准的种子 |
| `WXA_CI_AUTO_SYNC` | `0` | 设为 `1` 启用远程 CI 统一授权：自动发现项目、批准后增量同步远端白名单，并定时校验授权与私钥 |
| `WXA_CI_SYNC_INTERVAL_MS` | `900000` | 自动同步间隔（毫秒） |
| `WXA_WECHAT_CI_REMOTE_TIMEOUT_MS` | `10000` | 查询远程执行器状态的超时 |
| `WXA_CDP_URL` | 空 | 直接指定 CDP 地址；优先于自动解析 |
| `WXA_CDP_HOST` | 自动匹配网卡 | browser-hub 访问本容器用的地址 |
| `WXA_BROWSER_HUB_HOST` | `browser-hub` | CDP 主机名，会解析成 IP（Chromium 不接受域名 Host） |
| `WXA_BROWSER_HUB_PORT` | `9222` | CDP 端口 |
| `WXA_VENDOR_DIR` | `/baselib` | 镜像里由用户挂载的基础库目录 |

## REST API

启动项目示例：

```bash
curl -X POST http://NAS:3300/api/projects \
  -H 'content-type: application/json' \
  -d '{"path":"/workspace/miniprograms/paidadada-jifen"}'

curl -X POST http://NAS:3300/api/projects/<id>/start
curl http://NAS:3300/api/projects/<id>
```

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/health` | 后台、基础库、公共浏览器状态 |
| GET | `/api/projects` | 项目列表和运行状态 |
| POST | `/api/projects/discover` | 扫描工作区 |
| POST | `/api/projects` | 添加项目 `{path,name?}` |
| PATCH | `/api/projects/:id` | 修改名称、设备、基础库、环境变量等 |
| DELETE | `/api/projects/:id` | 删除后台配置（不删项目文件） |
| POST | `/api/projects/:id/start` | 启动 |
| POST | `/api/projects/:id/stop` | 停止 |
| POST | `/api/projects/:id/restart` | 重启 |
| GET | `/api/projects/:id/pages` | 页面路由和编译错误 |
| GET | `/api/projects/:id/logs` | 最近 500 条日志 |
| GET | `/api/projects/:id/events` | SSE：状态、编译、日志事件 |
| GET | `/api/projects/:id/screenshot` | PNG 截图，可带 `?path=`、`&fullPage=1` |
| POST | `/api/projects/:id/debug/start` | 创建本项目的调试 browser context |
| GET | `/api/projects/:id/debug/state` | 当前 URL、console、network |
| POST | `/api/projects/:id/debug/actions` | `navigate` / `click` / `fill` / `press` / `evaluate` / `waitFor` / `assert` |
| DELETE | `/api/projects/:id/debug` | 只关闭本任务的 context |
| GET/PUT/DELETE | `/api/projects/:id/setup` | 读取/保存/清除后台 setup |
| GET | `/api/projects/:id/tests` | 回归场景和最近报告 |
| POST | `/api/projects/:id/tests/run` | 运行固定回归场景 `{scenario}` |
| GET | `/api/projects/:id/tests/reports` | 测试报告列表 |
| GET | `/api/projects/:id/tests/reports/:reportId` | 完整报告和失败详情 |
| GET | `/api/projects/:id/tests/reports/:reportId/screenshots/:name` | 报告截图 |
| GET | `/api/projects/:id/wechat/status` | AppID、私钥指纹、真实 CI 开关、项目合法性 |
| POST | `/api/projects/:id/wechat/key/sync` | 管理员从项目 `.key` 同步私钥到远程执行器，只返回指纹（需 `x-wxa-confirm-flow: admin-ui` 和 `confirm:true`） |
| POST | `/api/projects/:id/wechat/authorize` | 工作台确认后签发一次性任务授权（需 `x-wxa-confirm-flow: admin-ui`） |
| POST | `/api/projects/:id/wechat/preview` | 生成预览二维码，默认 dry-run |
| POST | `/api/projects/:id/wechat/upload` | 上传开发版本，默认 dry-run |
| GET | `/api/projects/:id/wechat/history` | NAS 保存的预览/上传历史 |
| GET | `/api/projects/:id/wechat/tasks` | 远程任务列表（来自 NAS 历史） |
| GET | `/api/projects/:id/wechat/tasks/:taskId` | 远程任务进度/结果 |
| GET | `/api/projects/:id/wechat/tasks/:taskId/qrcode` | 远程预览二维码 PNG |

## 微信 CI

支持两种真实执行方式，默认仍是 dry-run：

- `local`：NAS 本机运行官方 `miniprogram-ci`，私钥放在 `WXA_WECHAT_KEY_DIR/<appid>.key`。
- `remote`：NAS 只负责生成安全上传产物，任务交给腾讯云 `wechat-ci-runner`；私钥落盘只在腾讯云 `/data/wechat-ci-runner/keys`，NAS 不额外保存副本。管理员可在工作台从项目 `.key` 显式同步到执行器，接口只返回指纹，私钥不会进入浏览器、日志、历史或 MCP。远程任务历史、结果和二维码由 NAS 保存；执行器只保留运行期内存任务，重启后不恢复、不重传。部署见 `packages/ci-runner/README.md`。

真实操作门禁（缺一不可）：

1. `WXA_WECHAT_CI_ENABLE=1`；
2. 项目已在工作台「远程 CI」页批准（自动同步模式下批准后会自动加入远端白名单）；
3. 用户在工作台弹窗中确认；
4. 请求带 `confirm:true`，并携带 NAS 服务端签发的一次性授权；授权与 AppID/动作/版本/描述完全匹配、2 分钟内有效且只能使用一次。

私钥同步不属于上传操作，但同样要求 `remote` 模式、执行器可达和 AppID 已批准；只有带 `x-wxa-confirm-flow: admin-ui` 且管理员确认的请求才会读取项目 `.key` 并转发。NAS 与执行器比对完整 SHA-256，一致时跳过，变更后需重新确认；响应只有 SHA-256 和短指纹，不含私钥内容。左侧「远程 CI」页集中展示项目/AppID、本地私钥、NAS 审批、腾讯云授权、远端私钥、指纹匹配、最近同步与失败原因。

任意 MCP 请求只传 `confirm:true` 没有一次性授权，无法绕过工作台确认。远程模式下页面会显示执行器连接、版本、队列、磁盘、远程私钥指纹和任务状态；远程不可达只影响真实 CI，不影响预览、项目管理、编译和自动化测试。上传成功只代表「微信开发版本」，不会自动提交审核、正式发布或设置体验版；预览二维码是手机临时预览，不是体验版。AppID 需要配置 IP 白名单并具备上传权限。

操作审计写入 `<data>/wechat/audit/audit-YYYY-MM-DD.jsonl`，不记录远程 Token 或私钥内容；私钥同步记录 `key:sync` 和指纹。

## 已知限制

- 浏览器通过 **HTTP + 局域网 IP** 访问时不是安全上下文：Service Worker 不可用。设置 `WXA_TLS_CERT_FILE` / `WXA_TLS_KEY_FILE` 后，后台和项目都走 HTTPS，预览地址自动使用 https；使用受信任证书（不是自签名）时 Service Worker 可用。自签名证书只能加密传输，浏览器仍会拒绝注册 SW。
- 调试截图和 console/network 需要 browser-hub 可达；不可达时预览仍然可用，调试面板会提示连接失败。
- 若宿主机/宿主机网络强制走 HTTP 代理，浏览器访问主机名会被代理拦成 502。后台在连 browser-hub 前会把 `WXA_CDP_HOST` 解析成 IPv4，走 IP 字面量绕过代理；仍失败时可显式把 `WXA_CDP_HOST` 设成容器在 `browser-hub-net` 里的 IP。
- 下载文件、摄像头/麦克风、专有音视频编解码依赖浏览器启动参数或编解码支持，公共浏览器不一定具备。
- 一个项目一个端口；切换设备或修改 setup 会重启项目，页面状态会重置。
- 只支持 `linux/amd64`（`miniprogram-compiler` 的 Linux 版本是 x86-64）。

## 验收记录

使用真实项目 `paidadada-jifen` 验证过：项目发现 → 启动 → 首页渲染 → 开始一桌 → 邀请页 → 牌桌 → 记一笔 → 分数更新 → 截图；CloudBase 的 `scoreRoom` 云函数通过 setup 的 `cloud.functions` 本地 mock，整个过程没有访问真实云环境。固定回归场景 `tests/regression/paidadada.json` 17 步全部通过；微信预览二维码和上传均完成 dry-run 验证。项目源码以只读方式挂载，后台只写 `/data`。