---
name: miniprogram-devops
description: 通过 miniprogram-preview 管理后台的多项目 REST API，发现/启动/停止微信小程序项目，读取编译错误和日志，打开预览，操作手机模拟器，执行截图、点击、填写、断言和自动化测试。需要调试真实微信小程序或给智能体提供统一调试入口时使用。
---

# miniprogram-devops（微信小程序预览与调试）

本技能调用 `miniprogram-preview` 管理后台。后台运行在独立容器（默认 3300），复用 `browser-hub` 的公共 Chromium；每个项目是独立的开发服务器进程。后台不会启动或关闭公共浏览器，只创建/关闭当前任务的 browser context。

## 何时使用

- 需要列出共享工作区里的小程序，启动/停止/重启某个项目。
- 需要拿到预览地址，打开手机模拟器或指定页面路由。
- 需要读编译错误、项目日志、浏览器 console 和网络请求。
- 需要截图、点击元素、填写输入框、执行页面脚本或做断言。
- 需要给真实项目配置 CloudBase 本地 mock，避免自动化测试误连生产云。


## 优先使用 MCP 工具

Codeg 已注册 `miniprogram-devops` MCP，优先直接调用工具，不需要手写 curl：

- 项目：`mini_project_list`、`mini_project_discover`、`mini_project_add`、`mini_project_get`、`mini_project_start`、`mini_project_stop`、`mini_project_restart`、`mini_project_preview`、`mini_project_pages`
- 页面：`mini_page_navigate`、`mini_page_action`、`mini_page_state`
- 证据：`mini_screenshot`、`mini_console`、`mini_network`
- Mock：`mini_mock_get`、`mini_mock_set`
- 测试：`mini_test_list`、`mini_test_run`、`mini_test_reports`、`mini_test_report`、`mini_test_screenshot`
- 微信：`mini_wechat_status`、`mini_wechat_preview_qr`、`mini_wechat_upload`、`mini_wechat_history`、`mini_wechat_tasks`、`mini_wechat_task_status`、`mini_wechat_task_qrcode`

典型自然语言：“启动 paidadada-jifen，创建一桌，给模拟牌友1 记 10 分，检查分数并截图”。智能体应自动按 `mini_project_list` → `mini_project_preview` → `mini_page_action` → `mini_page_state` → `mini_screenshot` 的顺序调用。

工具返回结构化 JSON；失败时 `isError: true` 和 `error.code/message`。不要猜测成功，按错误码继续修复。

## REST fallback

以下 curl 仅在 MCP 不可用时使用。

## 连接

默认地址：`http://<miniprogram-preview 所在主机>:3300`。如果设置了 `WXA_CONSOLE_TOKEN`，请求要带：

```bash
curl -H "Authorization: Bearer $WXA_CONSOLE_TOKEN" ...
```

先检查健康状态：

```bash
curl -s http://NAS:3300/api/health
```

返回里的 `baseLib.available` 必须是 `true`，`browser.ok` 表示公共浏览器可用。基础库不可用时先让用户通过 `BASELIB_DIR` 挂载合法来源的 `*.wxvpkg`，不要自行下载或分发微信基础库。

## 常用流程

### 1. 发现并启动项目

```bash
# 扫描工作区
curl -s -X POST http://NAS:3300/api/projects/discover

# 添加（path 是 project.config.json 所在目录）
curl -s -X POST http://NAS:3300/api/projects \
  -H 'content-type: application/json' \
  -d '{"path":"/workspace/miniprograms/paidadada-jifen"}'

# 启动并拿到 previewUrl/port
curl -s -X POST http://NAS:3300/api/projects/<id>/start
```

预览地址形如 `http://NAS:<port>/`；指定页面：`http://NAS:<port>/?path=pages/index/index&id=1`。

### 2. 看编译状态和日志

```bash
curl -s http://NAS:3300/api/projects/<id>          # state/lastBuild/lastError/port
curl -s http://NAS:3300/api/projects/<id>/pages    # pages + buildError
curl -s http://NAS:3300/api/projects/<id>/logs     # 最近 500 条
```

编译失败时把 `lastBuild.error` / `buildError` 原文反馈给用户，不要猜。

### 3. 调试 browser context

```bash
# 创建/复用本项目独立的 context
curl -s -X POST http://NAS:3300/api/projects/<id>/debug/start \
  -H 'content-type: application/json' -d '{"path":"pages/index/index"}'

# console + network + 当前 URL
curl -s http://NAS:3300/api/projects/<id>/debug/state

# 截图（也可用 GET /screenshot）
curl -s -o /tmp/preview.png http://NAS:3300/api/projects/<id>/screenshot
```

动作接口：

```bash
curl -s -X POST http://NAS:3300/api/projects/<id>/debug/actions \
  -H 'content-type: application/json' \
  -d '{"action":"click","selector":".btn-primary"}'

curl -s -X POST http://NAS:3300/api/projects/<id>/debug/actions \
  -H 'content-type: application/json' \
  -d '{"action":"fill","selector":"input","value":"测试用户"}'

curl -s -X POST http://NAS:3300/api/projects/<id>/debug/actions \
  -H 'content-type: application/json' \
  -d '{"action":"evaluate","script":"document.title"}'
```

支持 `navigate`、`click`、`fill`、`press`、`evaluate`、`waitFor`、`assert`（`expression` 或 `selector` + `text`）。操作完成后调用 `DELETE /api/projects/<id>/debug` 只关闭本任务的 context；**不要关闭 browser-hub 或其他人的标签页**。

### 4. 路由、设备、截图

- 路由：直接 `?path=pages/xxx/xxx`，或在调试动作里用 `navigate`。
- 设备：`PATCH /api/projects/<id>` 传 `{"device":"iphone-se"}`，后台会重启项目；可选 `iphone-x`、`iphone-se`、`iphone-14-pro-max`、`android-360`、`android-412`、`ipad`。
- 截图：`/api/projects/<id>/screenshot?path=...&fullPage=1`。

### 5. Mock / CloudBase

`GET /api/projects/<id>/setup` 读取当前 setup；`PUT` 保存后台生成的 setup（保存在 `/data`，不写只读工作区），保存后自动重启：

```bash
curl -s -X PUT http://NAS:3300/api/projects/<id>/setup \
  -H 'content-type: application/json' \
  --data-binary '{"source":"export default { cloud: { env: \"local-test\", functions: { scoreRoom: () => ({ ok: true, data: {} }) } } }"}'
```

CloudBase 默认完全本地 mock，不连接真实云；未配置的云函数会明确失败。不要把小程序的真实云环境密钥写进 setup。

## 安全与边界

- 工作区是**只读**的：不要要求后台修改项目源码；setup 覆盖写在数据目录。
- 不启动、不关闭、不重启公共浏览器；只操作自己创建的 context 和页面。
- 不连接生产 CloudBase；gateway 模式只允许显式配置的本地地址。
- 不删除测试或改断言来掩盖失败；浏览器能力限制（下载、摄像头、专有编解码、HTTP 局域网下的 Service Worker）要如实报告。
- 微信官方基础库是腾讯版权代码，不作为技能/镜像的一部分分发。

## 自动化测试

## 测试与缺陷修复流程

1. 用 `mini_project_preview` 启动并打开首页。
2. 用 `mini_page_action` 模拟真实用户操作，`mini_page_state` 读取页面 data、console 和网络。
3. 用 `mini_screenshot` 做视觉验收。
4. 用 `mini_test_run` 跑固定回归场景，读取 `mini_test_report` 的失败步骤和截图。
5. 发现缺陷后修改源码（源码修改由开发工作区负责，不要通过后台写入只读工作区）。
6. 重新编译/预览/测试，直到通过并生成报告。
7. 需要独立审核时，把报告和截图交给另一个智能体。

上传权限：默认 dry-run。MCP 的 `mini_wechat_preview_qr` 和 `mini_wechat_upload` 不提供真实调用参数，只做流程校验。真实预览/上传必须由管理员在 NAS 工作台弹窗确认，由服务端签发一次性授权；智能体不能用 `confirm:true` 绕过。远程任务由 NAS 保存，可用 `mini_wechat_history` / `mini_wechat_tasks` / `mini_wechat_task_status` / `mini_wechat_task_qrcode` 查询；只上传开发版本，不提交审核、不正式发布。私钥不会进入工具参数或返回结果；MCP 也没有同步私钥的工具。

真实项目验收记录见 `docs/console.md`，MCP 说明见 `docs/mcp.md`。