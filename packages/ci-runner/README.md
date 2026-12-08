# @open-wxa/wxa-ci-runner

腾讯云上的微信官方 CI 执行器。NAS 管理后台（`miniprogram-preview`）负责项目、打包和发起任务；本执行器只接收上传产物，用官方 `miniprogram-ci` 生成预览二维码或上传微信开发版本。

- 只使用官方 `miniprogram-ci`，不实现微信上传协议、不调用非官方接口。
- 私钥只放在腾讯云 `/opt/wechat-ci-runner/keys/<appid>.key`，只读挂载，不返回给 NAS、前端、MCP 或日志。
- 默认 `CI_ALLOW_REAL=0`；开启后仍需要 NAS 端的 AppID 白名单、确认口令和管理端认证。
- 任务并发 1；文件持久化任务状态；重启时运行中任务标记 `interrupted`，有包的 `pending` 任务恢复排队。
- 只上传「微信开发版本」。生成的是手机临时预览二维码；**不等于体验版，也不代表提交审核或正式发布**。

## 目录

```
packages/ci-runner/
  src/            执行器、协议、客户端、安全打包、HTTP 服务
  docker/         Tencent 专用 Dockerfile、compose、.env.example
  deploy/         首次安装和增量更新脚本
```

## API（只监听 Tailscale）

除 `GET /health` 外都要 `Authorization: Bearer $CI_RUNNER_TOKEN`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查，不返回密钥 |
| GET | `/api/v1/health` | 任务队列、磁盘、密钥状态 |
| GET | `/api/v1/status?appid=` | 同上，可带 AppID 的私钥指纹 |
| GET | `/api/v1/tasks?appid=&action=&status=&limit=` | 任务历史 |
| POST | `/api/v1/tasks?appid=&action=preview\|upload&version=&desc=&force=1` | 上传 `application/gzip` 包体 |
| GET | `/api/v1/tasks/:id` | 任务详情 |
| GET | `/api/v1/tasks/:id/qrcode` | 预览二维码 PNG |
| POST | `/api/v1/tasks/:id/cancel` | 取消；已开始的上传无法保证撤销 |

上传包请求头：`x-content-sha256`、`Idempotency-Key`、`x-wxa-operator`、`x-package-files`。包是 `buildUploadPackage` 生成的安全 tar.gz，不包含 `.git`、普通 `node_modules`、测试报告、Mock/Setup、`.env`、私钥；保留 `miniprogram_npm`、插件和运行资源。

任务状态：`pending`、`preparing`、`running`、`success`、`failed`、`cancelled`、`interrupted`。超时会把任务标为失败并说明已开始的上传可能仍在微信侧执行。

## 腾讯云部署

前置：Ubuntu x86_64、Docker 29 + Compose v2、Tailscale 地址 `100.97.35.0`，公网 IP 已加入微信上传 IP 白名单。

```bash
# 1. 目录（source 与持久化数据分离）
sudo mkdir -p /opt/wechat-ci-runner/{source,data,jobs,logs,keys}
sudo chown -R 1000:1000 /opt/wechat-ci-runner/{data,jobs,logs}
sudo chmod 700 /opt/wechat-ci-runner/keys

# 2. 拉代码（不要放在 keys/data 目录里）
sudo git clone <repo> /opt/wechat-ci-runner/source
sudo git -C /opt/wechat-ci-runner/source checkout develop

# 3. 首次配置；已有 .env 和 CI_RUNNER_TOKEN 不要覆盖
sudo cp /opt/wechat-ci-runner/source/packages/ci-runner/docker/.env.example /opt/wechat-ci-runner/.env
sudo chmod 600 /opt/wechat-ci-runner/.env
sudo sed -i "s#^CI_RUNNER_TOKEN=.*#CI_RUNNER_TOKEN=$(openssl rand -hex 32)#" /opt/wechat-ci-runner/.env
# CI_ALLOWED_APPIDS 填写真实 AppID，例如 wx843ce596d3d7679f

# 4. 构建并启动（只绑定 100.97.35.0:8310）
sudo bash /opt/wechat-ci-runner/source/packages/ci-runner/deploy/tencent-install.sh

# 5. 本机验证
curl -fsS http://100.97.35.0:8310/health
```

增量更新使用 `deploy/tencent-update.sh`，会保留 `.env`、私钥、任务和数据。

### 私钥配置

```bash
sudo install -o 1000 -g 1000 -m 600 /path/to/wx843ce596d3d7679f.key \
  /opt/wechat-ci-runner/keys/wx843ce596d3d7679f.key
sudo chmod 700 /opt/wechat-ci-runner/keys
sudo chown root:root /opt/wechat-ci-runner/keys
```

私钥目录只读挂载到容器；容器以 UID 1000 运行，因此文件必须对 UID 1000 可读。不要 `cat`、不要提交 Git、不要放进 NAS 或镜像。

### NAS 增量配置

在 NAS 的 `docker/.env` 增加（不要覆盖自定义的 compose override）：

```dotenv
WXA_WECHAT_CI_MODE=remote
WXA_WECHAT_CI_ENABLE=1
WXA_WECHAT_CI_REMOTE_URL=http://100.97.35.0:8310
WXA_WECHAT_CI_REMOTE_TOKEN=<与腾讯云 CI_RUNNER_TOKEN 相同>
WXA_WECHAT_CI_CONFIRM_TOKEN=<至少 16 字符，仅告知授权用户>
WXA_WECHAT_CI_ALLOWED_APPIDS=wx843ce596d3d7679f
```

然后 `./scripts/deploy-nas.sh`（保留 `compose.override.yml` 和 `update.sh`）。先只开验证，不要直接做真实上传。

## NAS → 腾讯云验证

```bash
TOKEN='<CI_RUNNER_TOKEN>'
curl -fsS -H "Authorization: Bearer $TOKEN" http://100.97.35.0:8310/api/v1/status?appid=wx843ce596d3d7679f
```

返回中 `uploadEnabled`、`queue`、`disk`、`key.keyConfigured` 可见；`keyFingerprint` 只是指纹。NAS 端：

```bash
curl -fsS -H "Authorization: Bearer $WXA_CONSOLE_TOKEN" \
  http://10.0.0.248:3300/api/projects/<projectId>/wechat/status
```

`mode=remote`、`remote.reachable=true`、`keyConfigured=true`、`appidAllowed=true`、`confirmConfigured=true` 才具备真实操作条件。

## 真实操作

真实预览/上传需要同时满足：

1. 腾讯云 `CI_ALLOW_REAL=1`，且私钥就位；
2. NAS `WXA_WECHAT_CI_ENABLE=1`；
3. NAS 配置 `WXA_WECHAT_CI_ALLOWED_APPIDS` 且包含当前 AppID；
4. NAS 管理 API 已启用 `WXA_CONSOLE_TOKEN`；
5. 请求带 `confirm:true`；
6. 请求带用户在对话/界面中明确提供的 `confirmToken`，而不是任意请求自行传 `true`。

操作会写入 NAS 的 `data/wechat/audit/` 和腾讯云 `logs/audit-*.jsonl`。

预览二维码是手机临时预览；上传结果只是微信开发版本。体验版、提交审核、正式发布不在本阶段实现，也没有使用任何非官方接口。

## 已知限制

- 已经开始上传后取消只能记录请求，不能保证撤销微信侧动作；超时同理。
- 腾讯云执行器不做源码构建。uni-app 等需先在 NAS 侧生成可上传产物，`miniprogramRoot` 必须指向编译结果。
- `Codeg` 环境没有 Docker Runtime，本仓库的 Dockerfile/compose 只做静态检查；真实镜像构建和部署由管理员在 NAS/Tencent 执行。
- 首次真实上传前请确认 AppID 的 IP 白名单和上传权限；本阶段验收只用模拟执行器，不尝试真实微信上传。
