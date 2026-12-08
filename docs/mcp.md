---
description: miniprogram-devops MCP：让 Codeg 里的 Claude、Codex、Qoder 等智能体用自然语言发现、启动、预览、调试、测试和上传微信小程序。
---

# miniprogram-devops MCP

MCP 服务只封装已有的 miniprogram-preview REST API，不重复实现项目进程、浏览器或测试逻辑。智能体通过工具调用完成小程序开发闭环。

## 启动与注册

```bash
pnpm --filter @open-wxa/wxa-mcp build
node scripts/register-miniprogram-mcp.mjs
node scripts/verify-miniprogram-mcp.mjs
```

注册脚本会更新以下用户级配置，并创建 Skill 软链接；默认备份原文件，可重复执行：

- Claude：`~/.claude.json`、`~/.claude-ali/.claude.json`、`~/.claude-olmx/.claude.json`、`~/.claude-codeg/.claude.json`
- Codex：`~/.codex/config.toml`
- Qoder：`~/.qoder/settings.json`
- Qoder CN：`~/.qoder-cn-codeg/settings.json`
- Skills：`~/.codeg/skills`、`~/.agents/skills`、各智能体的 `skills` 目录

公共配置样例：`mcp/miniprogram-devops.json`。

MCP 通过环境变量连接后台：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WXA_CONSOLE_URL` | `http://127.0.0.1:3300` | miniprogram-preview 地址 |
| `WXA_CONSOLE_TOKEN` | 空 | 后台设置了 token 时使用 |
| `WXA_MCP_SCREENSHOT_DIR` | 系统临时目录 | MCP 截图/二维码保存目录 |

> 本机开发用 `http://127.0.0.1:3300`；与正式容器同在 `browser-hub-net` 的智能体（Codeg 等）用内部地址 `http://miniprogram-preview:3300`；从宿主机/局域网其他机器调用时用 `http://<NAS-IP>:3300`。返回的预览链接使用 `WXA_CONSOLE_PUBLIC_HOST`，即 NAS 对外地址。

> 注册完成后需要重新打开对应智能体会话（或让 Codeg 重新加载 MCP），工具才会出现在会话里。

## 工具

| 分类 | 工具 |
| --- | --- |
| 项目 | `mini_health`、`mini_project_list`、`mini_project_discover`、`mini_project_add`、`mini_project_get`、`mini_project_start`、`mini_project_stop`、`mini_project_restart`、`mini_project_preview`、`mini_project_pages` |
| 页面 | `mini_page_navigate`、`mini_page_action`（click/fill/press/evaluate/waitFor/assert/waitForPage/callPageMethod）、`mini_page_state` |
| 证据 | `mini_screenshot`、`mini_console`、`mini_network` |
| Mock | `mini_mock_get`、`mini_mock_set` |
| 测试 | `mini_test_list`、`mini_test_run`、`mini_test_reports`、`mini_test_report`、`mini_test_screenshot` |
| 微信 CI | `mini_wechat_status`、`mini_wechat_preview_qr`、`mini_wechat_upload`、`mini_wechat_history`、`mini_wechat_tasks`、`mini_wechat_task_status`、`mini_wechat_task_qrcode`、`mini_wechat_task_cancel` |

所有工具返回结构化 JSON；失败返回 `isError: true` 和 `{ok:false,error:{code,message}}`，智能体可以据此继续修复。截图和二维码同时返回 MCP `image` 内容与本地文件路径。

## 自然语言调用示例

在任一已注册的智能体会话里可以直接说：

- “列出工作区里的小程序，启动 paidadada-jifen，打开首页预览。”
- “在 paidadada-jifen 里创建一桌，填昵称‘验收用户’，进入牌桌，给模拟牌友1 记 10 分，检查分数。”
- “截一张当前牌桌的图，检查有没有运行时错误和失败请求。”
- “运行 paidadada 核心流程回归测试，给我失败步骤和截图。”
- “生成微信预览二维码（dry-run 即可）；真实操作前先问我确认口令。”
- “把版本 0.1.0-test 上传为微信开发版本；先 dry-run。”
- “搜索 pages/board/board 的代码，修复刚才发现的问题，然后重新跑回归测试。”

智能体内部会依次调用 `mini_project_list` → `mini_project_preview` → `mini_page_action` → `mini_page_state` → `mini_screenshot` → `mini_test_run` 等工具。Codeg 负责编排和修复；本工作台不内置模型调用。

## 测试闭环

1. 需求分析（智能体）
2. 修改源码（智能体，工作区由开发容器负责，不是本后台写入）
3. 自动编译（项目 worker）
4. 浏览器预览（browser-hub 独立 context）
5. 模拟用户操作（`mini_page_action`）
6. 视觉和业务验收（`mini_screenshot`、`mini_page_state`）
7. 发现缺陷（console / network / 编译错误）
8. 修复并重新测试
9. 独立审核
10. 验收报告（`mini_test_run` / `mini_test_report`）

固定回归场景存放在 `tests/regression/*.json`，由 Playwright 驱动；探索式测试由智能体选择工具完成。禁止连接或修改真实生产数据库，云开发默认使用本地 mock。

## 微信上传权限

- 默认 dry-run，不访问微信服务器。
- 真实调用需要同时满足：后台 `WXA_WECHAT_CI_ENABLE=1`、管理端 `WXA_CONSOLE_TOKEN`、`WXA_WECHAT_CI_ALLOWED_APPIDS` 包含该 AppID、`<appid>.key` 私钥、工具参数 `real:true` 和 `confirm:true`，以及 `confirmToken` 与后台独立确认口令一致。
- `confirmToken` 必须来自用户在对话中的明确提供；智能体不得猜测、复用或自行填写。不要用 `confirm:true` 代替确认口令。
- 远程模式返回异步任务：`mini_wechat_upload` 后用 `mini_wechat_task_status` 查询；`mini_wechat_preview_qr` 会等待任务完成。
- 只上传开发版本，不自动提交审核、不正式发布、不设置体验版。
- 私钥只在执行器进程内读取，不进入 Git、日志、截图、前端响应或 MCP 结果；MCP 只返回私钥指纹。
- 请确认 AppID 已配置 IP 白名单，并在微信公众平台具备上传权限。