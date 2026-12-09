# miniprogram-preview Docker 部署

目标设备：飞牛 NAS / Intel N150 / linux-amd64。容器名 `miniprogram-preview`，默认端口 **3300**。

## 前置条件

1. Docker Engine + Docker Compose v2。
2. 已存在的 `browser-hub-net` 网络和 `browser-hub` 容器（CDP 9222）。如果网络不存在：
   ```bash
   docker network create browser-hub-net
   docker network connect browser-hub-net browser-hub
   ```
3. 一个只读的小程序工作区目录，例如 `/vol1/1000/miniprograms`。
4. 合法来源的微信基础库目录，例如 `/vol1/1000/wxa-baselib`，里面至少有一个 `.wxvpkg`：
   ```text
   /vol1/1000/wxa-baselib/
     3.7.0.wxvpkg
   ```
   **基础库不打进镜像。** 可以从已授权的微信开发者工具 `WeappVendor` 目录复制，或使用你们已确认授权的制品。

## 启动

```bash
cp docker/.env.example docker/.env
# 按实际情况修改 WORKSPACE_DIR、BASELIB_DIR、WXA_CDP_HOST 等
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --build
```

检查：

```bash
docker compose -f docker/docker-compose.yml ps
curl -s http://127.0.0.1:3300/api/health
docker logs -f miniprogram-preview
```

健康检查会确认后台、基础库和公共浏览器状态。`baseLib.available=false` 时先检查 `BASELIB_DIR` 和 `WXA_VENDOR_DIR`。

## 访问

- 管理后台：`http://<NAS IP>:3300/`
- 每个项目启动后由后台分配端口（默认 3400-3419，可用 `WXA_CONSOLE_PORT_RANGE` 覆盖），预览地址形如 `http://<NAS IP>:3400/`。
- 如果启用了 `WXA_CONSOLE_TOKEN`，首次打开可以带 `?token=...`，前端会保存到 localStorage；API 调用带 `Authorization: Bearer ...`。

## browser-hub 网络

- 后台通过 Docker DNS 解析 `browser-hub`，再替换成 IP 访问 CDP（Chromium 拒绝域名 Host）。
- `WXA_CDP_HOST` 是 **browser-hub 访问本容器**用的地址。默认 `miniprogram-preview`（compose 服务名）；如果 browser-hub 解析不到服务名，改成本容器在 `browser-hub-net` 上的实际 IP。
- 后台只会在调试/截图时创建独立 browser context，关闭时只关闭自己的 context，不会关闭公共浏览器或其他标签页。

## 只读工作区与数据

| 挂载 | 模式 | 用途 |
| --- | --- | --- |
| `/workspace` | `ro` | 小程序项目，只读；后台不会修改源码 |
| `/baselib` | `ro` | 用户提供的基础库 `.wxvpkg` |
| `/data` | `rw` | 项目配置、后台生成的 setup、基础库解包缓存、测试报告、微信上传历史 |
| `/tmp/wxa-console` | tmpfs | 编译临时文件 |

`docker-compose.yml` 使用 `read_only: true` 根文件系统 + tmpfs；项目进程的临时文件都在 tmpfs 和 `/data` 下。

微信上传私钥：`local` 模式单独只读挂载，宿主机目录 `WECHAT_KEYS_DIR` → `/data/wechat/keys`，文件按 `<appid>.key` 命名，权限至少对 UID 1000 可读。`remote` 模式不在 NAS 额外保存私钥副本；管理员可在工作台从项目 `.key` 显式同步到腾讯云执行器，响应只含指纹。私钥不会进入镜像、日志、测试报告或 MCP 响应。

## 更新与回滚

```bash
# 拉取最新代码并重建、启动、验收（在 NAS 的仓库目录执行）
PULL=1 ./scripts/deploy-nas.sh
# 只重启不重建：NO_BUILD=1 ./scripts/deploy-nas.sh

# 也可直接用 compose
docker compose -f docker/docker-compose.yml build --pull
docker compose -f docker/docker-compose.yml up -d
# 回滚：重新用上一个 tag 构建/启动，/data 卷保留项目配置
```

`deploy-nas.sh` 会等待 `/api/health` 并做启动验收：后台 ok、基础库可用为硬性条件，公共浏览器不可达仅告警。脚本保留现有 `docker/.env` 的自定义路径，并自动叠加 `docker/docker-compose.override.yml` / `docker/compose.override.yml`。`WXA_CONSOLE_PUBLIC_HOST` 默认 `10.0.0.248`（NAS 对外地址），后台返回的预览链接使用它，而不是容器内网 IP 或服务名。

项目配置在 `/data/projects.json`，后台 setup 在 `/data/setups/`。删除容器不会删除命名卷 `miniprogram-preview-data`。

## 测试与 MCP

- 固定回归场景在镜像内 `/app/tests/regression`，通过后台的「交付」页或 `/api/projects/:id/tests/run` 运行。
- MCP 不部署在容器里；它在 Codeg 宿主机上运行 `packages/mcp/dist/index.js`。与容器同在 `browser-hub-net` 的智能体使用内部地址 `WXA_CONSOLE_URL=http://miniprogram-preview:3300`，从宿主机/局域网调用时用 `http://<NAS-IP>:3300`。注册见 `docs/mcp.md`。
- 微信真实上传默认 dry-run。`WXA_WECHAT_CI_MODE=local` 时在本容器运行官方 miniprogram-ci；`remote` 时把安全打包产物交给腾讯云 `wechat-ci-runner`，NAS 不额外保存私钥副本。管理员可在工作台从项目 `.key` 显式同步到执行器，接口只返回指纹，私钥不进入浏览器、日志、历史或 MCP。
- 真实操作需要 `WXA_WECHAT_CI_ENABLE=1`、管理端 `WXA_CONSOLE_TOKEN`、AppID 白名单，以及工作台弹窗确认后签发的一次性授权；只上传开发版本，不提交审核、不发布。
- 腾讯云执行器部署、私钥权限、验收命令见 `packages/ci-runner/README.md`。

## 可选 HTTPS（Service Worker）

给后台和所有项目启用 HTTPS：

```yaml
services:
  miniprogram-preview:
    environment:
      WXA_TLS_CERT_FILE: /certs/fullchain.pem
      WXA_TLS_KEY_FILE: /certs/privkey.pem
      WXA_PROJECT_PROTOCOL: https
    volumes:
      - ./certs:/certs:ro
```

证书必须是浏览器信任的（例如 NAS 域名的 Let's Encrypt 证书），自签名证书只能加密传输，不能让 Service Worker 注册。项目端口与后台共用同一个主机名和证书。

## 安全

- 不要把 3300 和 CDP 9222 直接暴露到公网；至少加反向代理认证。
- `WXA_CONSOLE_TOKEN` 建议在共享网络里启用。
- 工作区只读，避免后台误改项目；如果确实需要写源码，应使用单独的开发容器，而不是放宽这里的挂载。
- 云开发默认只在浏览器内存 mock；不要配置真实生产环境密钥。

## 已知限制

- 通过 `http://NAS-IP` 访问时不是安全上下文，Service Worker 不可用；管理后台的 Playwright 网络/console/截图不受影响，但查看器和 Network 面板里的 mock 地址需要受信任 HTTPS 或浏览器启动参数。
- 下载文件、摄像头/麦克风、专有音视频编解码依赖浏览器能力；公共 browser-hub 不一定具备。
- `miniprogram-compiler` 只支持 Linux x86-64，镜像固定 `linux/amd64`。