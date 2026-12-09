# @open-wxa/wxa-ci-runner

腾讯云上的微信官方 CI 执行器。NAS 管理后台（`miniprogram-preview`）负责项目、打包、历史、二维码和确认流程；本执行器只接收上传产物，用官方 `miniprogram-ci` 生成预览二维码或上传微信开发版本。

- 只使用官方 `miniprogram-ci`，不实现微信上传协议、不调用非官方接口。
- 私钥落盘只在腾讯云 `/data/wechat-ci-runner/keys/<appid>.key`，不返回给前端、MCP 或日志。NAS 不额外保存副本；管理员可在工作台显式从项目 `.key` 同步到执行器，响应只含指纹。
- 默认 `CI_ALLOW_REAL=0`；开启后仍需要 NAS 端 AppID 白名单、管理端认证和工作台一次性确认。
- 任务状态只在内存中保留；单并发；重启后未完成任务不恢复、不自动重传，由 NAS 标记为中断/结果未知。
- 上传历史、任务结果和预览二维码由 NAS 保存，执行器不建数据库、不写历史。
- 只上传「微信开发版本」。生成的是手机临时预览二维码；**不等于体验版，也不代表提交审核或正式发布**。

## 目录

```
packages/ci-runner/
  src/             执行器、协议、客户端、安全打包、HTTP 服务
  deploy/          Dockerfile、compose、.env.example、首次安装和更新脚本
```

## API（只监听 Tailscale）

除 `GET /health` 外都要 `Authorization: Bearer $CI_RUNNER_TOKEN`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查，不返回密钥 |
| GET | `/api/v1/health` | 队列、磁盘、密钥状态 |
| GET | `/api/v1/status?appid=` | 同上，可带 AppID 的私钥指纹 |
| POST | `/api/v1/keys/:appid` | 管理员同步 RSA 私钥（PEM body），只返回指纹 |
| POST | `/api/v1/tasks?appid=&action=preview\|upload&version=&desc=&force=1` | 上传 `application/gzip` 包体 |
| GET | `/api/v1/tasks/:id` | 运行期任务详情 |
| GET | `/api/v1/tasks/:id/qrcode` | 预览二维码 PNG |

上传包请求头：`x-content-sha256`、`x-wxa-operator`、`x-package-files`。包是 `buildUploadPackage` 生成的安全 tar.gz，不包含 `.git`、普通 `node_modules`、测试报告、Mock/Setup、`.env`、私钥；保留 `miniprogram_npm`、插件和运行资源。

任务状态：`pending`、`running`、`success`、`failed`、`interrupted`。任务完成 24 小时后自动清理临时目录和内存记录；容器重启后旧任务不存在，NAS 会把未完成任务标为 `interrupted`，不会自动重试。

## 腾讯云首次部署

前置：Ubuntu 26.04 x86_64、Docker 29 + Compose v2、Tailscale 地址 `100.97.35.0`，公网出口 IP 已加入微信上传 IP 白名单。

```bash
sudo mkdir -p /data/wechat-ci-runner
sudo git clone --branch develop https://github.com/qmwxw/wxa-runner.git /data/wechat-ci-runner/source
sudo bash /data/wechat-ci-runner/source/packages/ci-runner/deploy/tencent-install.sh
# 首次会生成 /data/wechat-ci-runner/.env（Token 不显示）后退出
sudo sed -i 's/^CI_ALLOWED_APPIDS=.*/CI_ALLOWED_APPIDS=wx843ce596d3d7679f/' /data/wechat-ci-runner/.env
sudo bash /data/wechat-ci-runner/source/packages/ci-runner/deploy/tencent-install.sh
curl -fsS http://100.97.35.0:8310/health
```

`CI_ALLOW_REAL=1` 前必须填写 `CI_ALLOWED_APPIDS`（仅首次播种）或已存在 `config/allowlist.json`，执行器不会在空白名单下执行真实任务。之后白名单由 NAS 工作台批准后通过 API 增量维护，不需要再改 `.env` 或重启容器。

首次安装会创建：

```
/data/wechat-ci-runner/
  source/               Git 源码
  keys/                 <appid>.key，运行用户（脚本自动识别，默认 UID 1000）可读写
  tmp/                  运行期临时文件，运行用户可写
  config/allowlist.json 动态白名单，原子写入，运行用户可读写
  .env                  CI_RUNNER_TOKEN、CI_ALLOW_REAL、CI_ALLOWED_APPIDS
  docker-compose.yml
  update.sh
```

脚本会从新构建的镜像里探测实际运行 UID/GID，自动校正 `keys/`、`tmp/`、`config/` 的属主（目录 0700、私钥/白名单文件 0600），并在启动前用只读根文件系统 + 相同挂载/用户做写探测。不会修改私钥、Token、白名单文件内容，也不会使用 0777 或 root 运行。

一键更新：

```bash
sudo /data/wechat-ci-runner/update.sh
```

更新会保留 `.env`、`keys/`、`tmp/`、`config/`，重新拉取源码并重建镜像。已安装的旧 `update.sh` 会先从源码切换到新版本；如果旧脚本没有自升级逻辑，首次请直接运行源码里的脚本：

```bash
sudo bash /data/wechat-ci-runner/source/packages/ci-runner/deploy/tencent-update.sh
```

### 升级失败诊断与回滚

构建完成后、启动容器前会先做权限预检；预检失败不会替换正在运行的旧容器，并会恢复镜像标签和 compose 后退出。容器已经启动但健康检查失败时，脚本会输出 `docker compose ps`、容器状态/重启次数、过滤 Token 后的最近日志以及权限/白名单关键错误，并自动回滚到上一版本镜像（首次部署无历史镜像时停止容器，避免持续重启）。

- 健康检查地址默认取 `.env` 的 `CI_BIND_IP:CI_PORT`，也可用 `CI_HEALTH_URL=...` 覆盖。
- 回滚使用 `docker-compose.yml.prev` 与启动前记录的镜像 ID；回滚后仍不健康会保留该镜像 ID 供人工排查。
- 不要通过 `chmod 777` 或把容器改成 root 来绕过 `EACCES`；重跑部署脚本即可按实际运行用户修正属主。
- Summer 编译缓存在任务目录 `/app/tmp/<taskId>` 下；预检会实际创建/删除 `/app/tmp` 中的目录，覆盖同类只读/权限问题。

Docker 权限集成测试默认跳过（`Codeg` 环境没有 Docker），在具备 Docker 的机器上执行：

```bash
docker pull node:22-bookworm-slim
WXA_DOCKER_TESTS=1 pnpm vitest run tests/integration/ciRunnerDockerPermissions.test.ts
```

### 从旧目录迁移

旧部署在 `/opt/wechat-ci-runner` 时，先停旧容器，再复制 `.env`（保留原 `CI_RUNNER_TOKEN`）和 `keys/`，不需要重新生成 Token：

```bash
sudo docker compose -f /opt/wechat-ci-runner/docker-compose.yml down
sudo mkdir -p /data/wechat-ci-runner/keys /data/wechat-ci-runner/tmp /data/wechat-ci-runner/config
sudo install -o root -g root -m 600 /opt/wechat-ci-runner/.env /data/wechat-ci-runner/.env
sudo cp -a /opt/wechat-ci-runner/keys/. /data/wechat-ci-runner/keys/
# 下面的 install 脚本会自动探测镜像运行用户并修正 keys/tmp/config 属主，无需手工 chown。
sudo git clone --branch develop https://github.com/qmwxw/wxa-runner.git /data/wechat-ci-runner/source
sudo bash /data/wechat-ci-runner/source/packages/ci-runner/deploy/tencent-install.sh
curl -fsS http://100.97.35.0:8310/health
```

旧 `.env` 里的 `/opt` 数据、任务、日志路径不再使用；新执行器只保留内存任务和 `tmp/`。确认新容器健康后，再自行决定是否删除 `/opt/wechat-ci-runner`。

### 私钥配置

推荐从 NAS 工作台同步：左侧「远程 CI」页找到项目，先批准 AppID，再点击“同步私钥”。确认后 NAS 会读取项目 `.key/private.<appid>.key`（或 `.key/<appid>.key`），通过 Tailscale 调用 `POST /api/v1/keys/:appid`。执行器校验 RSA（至少 2048 位）后原子写入 `keys/<appid>.key`（0600），返回完整 SHA-256 和 12 位指纹；私钥不会进入浏览器、日志、历史或 MCP 结果。

该操作要求 NAS 处于 `remote` 模式、执行器可达、AppID 已在 NAS 工作台批准（批准后自动进入远端白名单），并在工作台弹窗确认。同步前会比对完整 SHA-256，一致时跳过；远端已有不同私钥时必须重新确认。NAS 审计只记录 `key:sync` 和 SHA-256，不记录私钥内容。

也可以手动安装：

```bash
sudo install -o 1000 -g 1000 -m 600 /path/to/wx843ce596d3d7679f.key \
  /data/wechat-ci-runner/keys/wx843ce596d3d7679f.key
sudo chown -R 1000:1000 /data/wechat-ci-runner/keys
sudo chmod 700 /data/wechat-ci-runner/keys
```

容器以镜像内的非 root 用户运行（官方 `node` 镜像默认 UID/GID 1000；部署脚本会自动探测），目录属主为该用户、权限 0700，私钥文件 600。不要改成 `root:root 700`，否则非 root 容器无法读取。`keys/` 需要可写，因为管理员同步接口会原子替换私钥文件。不要把私钥提交 Git、写入日志/镜像，或在 NAS 额外保存副本。需要手工安装私钥时，属主应使用脚本探测到的运行用户，可运行 `sudo /data/wechat-ci-runner/update.sh` 让脚本自动校正。

## NAS 增量配置

在 NAS 的 `docker/.env` 增加（不要覆盖现有 `compose.override.yml` 和挂载配置）：

```dotenv
WXA_WECHAT_CI_MODE=remote
WXA_WECHAT_CI_ENABLE=1
WXA_WECHAT_CI_REMOTE_URL=http://100.97.35.0:8310
WXA_WECHAT_CI_REMOTE_TOKEN=<与腾讯云 CI_RUNNER_TOKEN 相同>
WXA_WECHAT_CI_ALLOWED_APPIDS=wx843ce596d3d7679f
WXA_CI_AUTO_SYNC=1
```

`WXA_WECHAT_CI_ALLOWED_APPIDS` 只在首次生成 `data/ci-sync.json` 时作为已批准种子；之后新增项目在「远程 CI」页逐个批准。`WXA_CI_AUTO_SYNC=1` 启用启动/配置变化/定时增量同步。

然后按现有方式更新：

```bash
./scripts/deploy-nas.sh
```

不需要 `WXA_WECHAT_CI_CONFIRM_TOKEN`；真实操作由工作台弹窗确认后自动签发一次性授权。

## 真实操作

真实预览/上传需要同时满足：

1. 腾讯云 `CI_ALLOW_REAL=1`，且私钥就位；
2. NAS `WXA_WECHAT_CI_ENABLE=1`；
3. NAS 已由管理员在「远程 CI」页批准该项目（未启用自动同步时仍可用旧 `WXA_WECHAT_CI_ALLOWED_APPIDS`）；
4. 用户在工作台弹窗中确认；
5. NAS 服务端签发的一次性授权与 AppID/动作/版本/描述完全匹配、未过期且未使用。

MCP 工具只能做 dry-run 和查询；即使传 `confirm:true` 也没有一次性授权，不能绕过工作台确认。授权 2 分钟有效、单次使用、绑定操作内容。

审计写入 NAS `data/wechat/audit/`；腾讯云只通过 stdout 日志记录任务，不使用独立日志服务。预览二维码是手机临时预览；上传结果只是微信开发版本。

## 已知限制

- 腾讯云执行器不做源码构建。uni-app 等需先在 NAS 侧生成可上传产物，`miniprogramRoot` 必须指向编译结果。
- 已经开始的上传无法撤销；超时同理。执行器不提供取消接口。
- `Codeg` 环境没有 Docker Runtime，本仓库的 Dockerfile/compose 只做静态检查；真实镜像构建和部署由管理员在腾讯云执行。
- 首次真实上传前请确认 AppID 的 IP 白名单和上传权限；本阶段验收只用模拟执行器，不尝试真实微信上传。
