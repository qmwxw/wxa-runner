---
description: wxa-runner 恢复与三阶段开发的进度、架构、测试结果、已知缺陷和下一阶段计划。
---

# 开发进度与已知缺陷

## 已完成

### 第一阶段：源码恢复与可运行性

- 从 `main` 创建 `develop`，保留原始源码。
- 依赖安装、构建、单元/集成测试、真实示例运行通过。
- 修复 Linux 双栈 `localhost` 连接失败、非安全上下文 `crypto.randomUUID` 缺失。
- 明确原项目下架状态、npm 依赖可用性和微信基础库授权边界。

### 第二阶段：预览管理后台

- `miniprogram-preview` 多项目后台：项目发现、启动/停止/重启、独立进程/端口、日志、编译错误、手机模拟器、路由/设备切换、console、网络、Mock/Setup、截图。
- 复用 browser-hub CDP；每个调试会话独立 context，不关闭公共浏览器。
- 本地 CloudBase mock：callFunction、database、storage；未配置函数明确失败。
- Dockerfile、compose、NAS 一键部署脚本。

### 第三阶段：MCP 与微信上传

- `miniprogram-devops` MCP：27 个工具，覆盖项目、页面、截图、console/network、Mock、回归测试、微信 CI。
- 注册到 Claude、Claude-ali、Claude-olmx、Claude-codeg、Codex、Qoder、Qoder CN 的用户配置；Skill 软链接到各 skills 目录。
- 固定回归场景 `tests/regression/paidadada.json`，17 步；报告和截图保存在 `/data/reports`。
- 微信官方 CI：`miniprogram-ci` 预览二维码、上传开发版本、进度、历史、合法性检查；默认 dry-run，真实调用需要开关、私钥和管理员工作台一次性授权。
- 腾讯云远程执行器：NAS 安全打包后经 Tailscale 提交任务；执行器单并发、内存任务、只上传开发版本。管理员可在工作台从项目 `.key` 显式同步私钥，执行器只返回指纹。
- 可选 HTTPS：配置证书后后台和项目都走 HTTPS，为受信任证书下的 Service Worker 提供安全上下文。

## 架构

```text
Codeg 智能体
  └─ miniprogram-devops MCP（stdio，packages/mcp）
       └─ REST/SSE
            └─ miniprogram-preview（packages/console）
                 ├─ ProjectManager / ProjectRuntime（每项目一个 worker 进程 + 动态端口）
                 ├─ ConfigStore / PathGuard / WorkspaceScanner
                 ├─ ScenarioRunner（Playwright + JSON 场景）
                 ├─ WechatCi（miniprogram-ci，dry-run 默认）
                 └─ BrowserHub（复用 browser-hub CDP，独立 context）
                      └─ browser-hub Chromium
```

小程序运行时本身仍是 `@open-wxa/wxa-runner-core`：官方基础库 + wcc/wcsc，不重写编译器和运行时。

## 测试结果

| 项目 | 结果 |
| --- | --- |
| 单元 + 集成 | 60 文件，776 passed / 1 skipped |
| e2e 定向（CDP） | testApi 9、webView 12、cloud 2，全部通过 |
| Playwright fixture 全量 | 38 passed / 1 failed / 1 skipped（web-view COOP 弹窗被公共浏览器拦截） |
| 真实项目回归 | paidadada 17/17 步通过，约 9–42 秒 |
| Codeg 自然语言调用 | Claude、Qoder CN 均通过 MCP 完成查询/启动/预览/截图/回归 |
| 微信 CI | dry-run 二维码、上传、历史通过；真实调用被开关/私钥/确认拦住 |
| Docker | 文件已准备；当前 Codeg 容器无 Docker CLI/daemon，未实际构建 |

## 已知缺陷

| 优先级 | 问题 | 现状/计划 |
| --- | --- | --- |
| P0 | HTTP 局域网地址下 Service Worker 不可用 | 已支持可选 TLS；需要受信任证书，自签名不够。查看器和 Network mock 显示仍受此限制 |
| P1 | 插件页 `wx.request` 的 route mock 在远程浏览器下失败 | 普通页面正常；继续定位插件子上下文/请求域时序 |
| P1 | showcase swiper 鼠标拖动在远程 Chrome 下失败 | movable-view 正常；属远程输入行为差异 |
| P1 | web-view COOP 弹窗在已启动公共浏览器中被拦截 | 需要 `--disable-popup-blocking` 或本地 Chrome |
| P2 | 下载文件、摄像头/麦克风、专有音视频编解码 | 依赖浏览器启动参数/构建；本地 Chrome 测试可覆盖 |
| P2 | 多基础库版本 | 已支持外部挂载和选择；当前环境只有 3.7.0 |
| P2 | 自动设置微信体验版 | 未实现；只上传开发版本，避免误操作，需在公众平台手动设置 |
| P2 | Docker 实际构建/局域网验收 | 需要用户在有 Docker 权限的 NAS 上执行 `scripts/deploy-nas.sh` |

## 下一阶段建议

1. 在 NAS 上执行一键部署，完成容器重启/挂载/动态端口/异常恢复验收。
2. 配置受信任 HTTPS（域名 + 证书）验证 Service Worker 和查看器。
3. 修复插件请求和 swiper 远程浏览器问题。
4. 按 AppID 配置微信私钥和白名单，做一次真实预览/上传（需明确授权）。
5. 增加更多项目的固定回归场景。