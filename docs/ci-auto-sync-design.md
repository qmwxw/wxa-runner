# 小程序 CI 自动同步（第二阶段）架构方案

状态：已在 `develop` 分支实现，未部署生产。代码、集成测试和工作台页面均已完成；本文已按最终实现更新，微信真实预览/上传的一次性授权机制未改变。

适用范围：NAS 上的 `miniprogram-preview` 管理后台（3300）与腾讯云 `wechat-ci-runner`（8310）。

## 1. 现状与缺口

### 1.1 当前链路

```
NAS 工作台
  -> ProjectManager / projects.json
  -> WechatCi
       -> 本地模式：NAS 的 keys/<appid>.key
       -> 远程模式：RemoteCiClient -> 腾讯云 wechat-ci-runner
                                      -> .env 的 CI_ALLOWED_APPIDS
                                      -> keys/<appid>.key
                                      -> miniprogram-ci
```

### 1.2 具体缺口

| 缺口 | 现状 | 影响 |
| --- | --- | --- |
| 白名单是启动期配置 | 腾讯云只在启动时读取 `.env` 的 `CI_ALLOWED_APPIDS`，没有修改接口 | 新增 AppID 必须改 `.env` 并重启执行器 |
| NAS 白名单也是启动期配置 | `WXA_WECHAT_CI_ALLOWED_APPIDS` 在容器创建时注入 | 新增项目必须重建 3300 容器 |
| 私钥同步是手工单项目操作 | 工作台逐个点击“同步到执行器” | 项目多时容易漏、无法看到全局状态 |
| 无自动检测 | 只有点同步时才读取 `.key` | 不知道哪些项目已具备私钥 |
| 指纹不可核对 | 执行器只返回 12 位 SHA-256 前缀 | 无法证明 NAS 与远端是同一份私钥 |
| 无待授权清单 | 新项目直接进入项目列表 | 管理员不知道哪些 AppID 还没授权 |
| 删除不撤销 | `DELETE /api/projects/:id` 只删本地记录 | 远端白名单和私钥残留 |
| 游戏项目不支持 | `parseProject`、`validateProject`、`miniprogram-ci` 都要求 `app.json` | `compileType: "game"` 的项目无法注册/CI |

### 1.3 当前实例的实测状态

- NAS 3300 可直接访问，健康检查正常；已注册 3 个项目。
- 腾讯云 8310 经 Tailscale 可达，`/health` 正常。
- 腾讯云白名单：`wxc96fdd7b4ef966bb`、`wx843ce596d3d7679f` 已允许；`wx7b4fa102160f5890`、`wxc5e9a22483412a1c` 未允许。
- 腾讯云仅 `wxc96fdd7b4ef966bb` 有私钥；其余 3 个未配置。
- NAS 当前运行容器仍使用旧环境，仅允许 `wxc96fdd7b4ef966bb`。
- 四个项目的 `.key/private.<appid>.key` 均存在（1679 字节，`0700`），未读取内容。
- `nuodong-jiantou-xiaochu` 是游戏项目，只有 `game.json`，当前无法被控制台发现/添加，也无法通过 `WechatCi.validateProject`。

## 2. 目标与非目标

### 2.1 目标

1. 自动发现工作区中的项目、AppID 和 `.key`，生成“待授权”候选。
2. 管理员确认后，自动把 AppID 加入腾讯云白名单，无需重启执行器。
3. 管理员确认后，自动把项目 `.key` 同步到腾讯云；未确认绝不发送。
4. 用完整 SHA-256 校验 NAS 私钥与远端私钥是否一致。
5. 新增项目自动进入待授权列表；已授权项目显示同步/漂移状态。
6. 删除项目时可撤销远端白名单和私钥；远端不可达时保留待撤销任务并重试。
7. 腾讯云重启后白名单和私钥仍然有效（持久化到挂载目录）。
8. 不削弱现有安全边界：真实预览/上传仍需工作台一次性授权，AppID 授权和私钥确认都不能被跳过。

### 2.2 非目标

- 不自动执行真实预览/上传。
- 不自动批准新 AppID。
- 不把私钥保存到 NAS 数据库、日志、前端或 MCP 结果。
- 不持久化腾讯云运行中的 CI 任务（仍按现有设计，重启后由 NAS 标记中断）。
- 不引入远程执行器上的用户体系；仍使用 `CI_RUNNER_TOKEN` + Tailscale。

## 3. 安全不变量

1. **双确认**：新增 AppID、同步私钥、撤销授权都必须由工作台发起，并带 `x-wxa-confirm-flow: admin-ui` 与 `confirm: true`。
2. **真实操作授权不变**：`/api/projects/:id/wechat/authorize` 及 `preview`/`upload` 的一次性授权逻辑不改。
3. **私钥只读一次**：NAS 只在管理员确认的同步请求中读取 `.key`，校验 RSA ≥ 2048 位，发送后立即释放 Buffer；不写盘、不写日志。
4. **远端白名单是最终闸门**：即使 NAS 认为已批准，执行器仍必须以本地白名单为准；`CI_ALLOW_REAL=1` 时白名单不能为空。
5. **失败关闭**：白名单文件损坏且 `CI_ALLOW_REAL=1` 时执行器拒绝启动，不回退到可能过期的 `.env`。
6. **审计不含秘密**：只记录动作、AppID、操作者、结果、SHA-256 指纹，不记录私钥内容和 Token。
7. **不自动删除**：自动同步默认只做增量添加；移除 AppID/私钥必须由删除项目或显式撤销触发。

## 4. 持久化与数据模型

### 4.1 选型

不新增数据库。沿用现有 `ConfigStore` 的版本化 JSON + 原子写入模式：

- NAS 侧数据量小（项目、同步状态、待办），单进程写入。
- 避免给 NAS 镜像引入 SQLite/原生依赖和额外迁移工具。
- 现有 `projects.json` 已有损坏备份和 `0600` 原子写机制，可复用。

如果后续需要多实例或审计查询，再迁移到 SQLite；本文第 11 节给出等价表结构。

### 4.2 NAS 项目数据：不迁移 `projects.json`

最终实现没有修改 `projects.json` 的结构，也没有引入 v1 -> v2 迁移。CI 审批、私钥检测和远端同步状态全部保存在独立文件 `data/ci-sync.json` 中，原因：

- 避免改动现有项目数据，升级/回滚不会影响项目路径、端口、设备、setup；
- CI 状态由 `CiSyncService` 单独维护，损坏时可整体重建，不影响项目注册表；
- 旧版本代码直接忽略 `ci-sync.json`，回滚安全。

项目记录与 CI 记录通过 `projectId` 关联；`CiSyncService.ensureProjects()` 会在启动、工作台刷新和配置变化时补齐缺失记录：

- 首次部署且 `data/ci-sync.json` 不存在时，`WXA_WECHAT_CI_ALLOWED_APPIDS` 中的 AppID 自动标记为 `approved`（legacy 兼容）；
- 之后新增的项目一律为 `pending`，必须由管理员在工作台批准；
- 项目 AppID 或本地私钥发生变化时，记录会更新 SHA-256 并提示管理员重新确认。

### 4.3 NAS `data/ci-sync.json` v1（新增，已实现）

`CiStateStore` 原子写入 `0600` 文件，损坏时自动备份为 `ci-sync.json.corrupt-<时间戳>` 并重新初始化：

```json
{
  "version": 1,
  "projects": [
    {
      "projectId": "p_...",
      "appid": "wx...",
      "approval": "pending | approved | revoked",
      "approvedAt": "2026-12-09T...",
      "approvedBy": "admin",
      "revokedAt": null,
      "localKeyPath": ".key/private.wx....key",
      "localKeySha256": "...",
      "remoteKeySha256": "...",
      "remoteKeyFingerprint": "12 位",
      "remoteAllowed": true,
      "allowlistRevision": 7,
      "keyState": "missing | detected | pending | synced | mismatch | error",
      "lastSyncAt": "2026-12-09T...",
      "lastError": null,
      "updatedAt": "2026-12-09T..."
    }
  ],
  "tombstones": [
    {
      "appid": "wx...",
      "projectId": "p_...",
      "revokedAt": "2026-12-09T...",
      "revokedBy": "admin",
      "allowlistRemoved": false,
      "keyRemoved": false,
      "lastError": null,
      "attempts": 0,
      "nextRetryAt": "2026-12-09T..."
    }
  ],
  "remote": {
    "url": "http://100.97.35.0:8310",
    "reachable": true,
    "allowlistRevision": 7,
    "allowlistCount": 3,
    "lastSyncAt": "2026-12-09T...",
    "lastError": null,
    "nextRetryAt": null,
    "attempts": 0
  },
  "updatedAt": "2026-12-09T..."
}
```

说明：

- 只保存 SHA-256/12 位指纹，绝不保存私钥内容；私钥同步时临时读取 `.key`。
- `tombstones` 是显式撤销的待办队列，后台按 `[5s,15s,30s,60s,5m,15m,1h]` 退避重试。
- 自动同步只做增量添加，不删除远端未知 AppID；只有墓碑会删除白名单/私钥。
- 远端存在未由当前 NAS 项目批准的 AppID 时，只记录在 `remote.lastError`，不自动清理。

### 4.4 腾讯云 `config/allowlist.json` v1（新增）

```json
{
  "version": 1,
  "appids": ["wxc96fdd7b4ef966bb", "wx843ce596d3d7679f"],
  "revision": 7,
  "updatedAt": "2026-12-09T...",
  "updatedBy": "nas-admin",
  "source": "file"
}
```

- 默认路径 `/app/config/allowlist.json`，通过 `CI_ALLOWLIST_FILE` 覆盖。
- 首次启动文件不存在时，用 `CI_ALLOWED_APPIDS` 播种并写入。
- 文件存在时以文件为准；`CI_ALLOWLIST_MODE=env` 可强制回退到 `.env`（仅回滚用）。
- 写入使用 `0600`、临时文件 + `fsync` + `rename`，保留 `allowlist.json.bak`。
- 删除最后一个 AppID 且 `CI_ALLOW_REAL=1` 时拒绝（`409 E_ALLOWLIST_EMPTY`）。

## 5. 接口设计

### 5.1 NAS 新增/扩展接口（已实现）

所有新接口仍在 `/api` 下，3300 内网免登录；但批准、撤销、同步私钥必须带 `x-wxa-confirm-flow: admin-ui` 和请求体 `confirm: true`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/ci/state` | 远端状态、项目授权明细；`?candidates=1` 附带发现但未添加的项目 |
| POST | `/api/ci/sync` | 手动触发一次增量同步（不需要管理员确认，只添加已批准 AppID） |
| GET | `/api/projects/:id/ci/status` | 刷新并返回单个项目状态 |
| POST | `/api/projects/:id/ci/approve` | 管理员批准 AppID；可选 `syncKey: true` |
| POST | `/api/projects/:id/ci/revoke` | 管理员撤销；`revokeRemote` 默认 true，`revokeKey` 默认 false |
| POST | `/api/projects/:id/ci/sync` | 同步单个项目（仍执行全局增量同步） |
| POST | `/api/projects/:id/ci/key/sync` | 管理员确认后读取并同步 `.key`，带 `expectedKeySha256` 防止指纹变化 |
| DELETE | `/api/projects/:id` | 默认不撤销远端；`revokeRemote: true` 时才创建撤销墓碑 |

#### `POST /api/projects/:id/ci/approve`

请求头：`x-wxa-confirm-flow: admin-ui`

```json
{ "confirm": true, "syncKey": true }
```

响应：

```json
{
  "project": { "...": "CiProjectStatus" },
  "keySync": { "skipped": false, "keySha256": "...", "message": "..." }
}
```

行为：

1. 清除同 AppID 的撤销墓碑，`approval = approved`，写入 `ci-sync.json`。
2. 立即执行一次增量同步，把 AppID 加入远端白名单。
3. `syncKey: true` 时继续同步私钥；只有白名单已经生效后才会安装，避免 403。
4. 审计只记录 AppID、操作者、动作和 SHA-256，不记录私钥内容。

#### `POST /api/projects/:id/ci/revoke`

```json
{ "confirm": true, "revokeRemote": true, "revokeKey": false }
```

行为：

- `approval = revoked`，写入撤销墓碑。
- 后台先删除远端私钥（执行器删除私钥要求 AppID 仍在白名单），再移除白名单。
- 若删除最后一个白名单 AppID 被 `E_ALLOWLIST_EMPTY` 拒绝，墓碑保留并重试。
- 远端不可达时接口不失败，墓碑在后台按退避重试。

#### `DELETE /api/projects/:id`

```json
{ "confirm": true, "revokeRemote": false, "revokeKey": false }
```

- 默认只删除项目配置和本地 CI 记录，远端白名单与私钥保持不变。
- `revokeRemote: true` 时必须带管理员确认头，且没有其他已批准项目共用该 AppID，才创建墓碑。
- 工作台提供“保留远端授权并删除”和“同时撤销远端授权”两个选项。

### 5.2 腾讯云执行器新增接口（已实现）

除 `/health` 外全部要求 `Authorization: Bearer $CI_RUNNER_TOKEN`，白名单和私钥写操作沿用 IP 限流。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/allowlist` | 读取当前白名单、revision、更新人和来源 |
| PUT | `/api/v1/allowlist/:appid` | 增量添加单个 AppID，立即生效 |
| DELETE | `/api/v1/allowlist/:appid` | 移除单个 AppID，立即生效 |
| GET | `/api/v1/keys/:appid` | 返回私钥元数据和完整 SHA-256，不返回内容 |
| POST | `/api/v1/keys/:appid` | 安装私钥；默认拒绝覆盖不同私钥 |
| DELETE | `/api/v1/keys/:appid` | 删除 `keys/<appid>.key`，幂等 |
| GET | `/api/v1/status?appid=` | 返回完整 `keySha256` |

采用按 AppID 的 `PUT/DELETE`，而不是整表替换：NAS 只做增量添加，多个 NAS 或人工操作不会互相覆盖，也不会误删未知 AppID。

#### `PUT /api/v1/allowlist/:appid`

请求头可选 `x-wxa-operator`（仅用于审计）。

响应：

```json
{
  "ok": true,
  "appid": "wx...",
  "changed": true,
  "allowlist": {
    "appids": ["..."],
    "revision": 8,
    "updatedAt": "2026-12-09T...",
    "updatedBy": "nas-ci-sync",
    "source": "file"
  }
}
```

规则：

- 重复添加返回 200 且 `changed: false`，保证幂等。
- `CI_ALLOWLIST_MODE=env` 时返回 `409 E_ALLOWLIST_READONLY`，作为应急回滚。
- 更新内存白名单后 `KeyStore.require/install` 立即使用新列表，无需重启。
- 原子写入 `config/allowlist.json`（`0600` + `fsync` + `rename`），保留 `allowlist.json.bak`。
- 不自动删除任何私钥。

#### `DELETE /api/v1/allowlist/:appid`

- 幂等：不存在时返回 `changed: false`。
- `CI_ALLOW_REAL=1` 且删除后为空时返回 `409 E_ALLOWLIST_EMPTY`。
- 不自动删除私钥；私钥删除只由 `DELETE /keys/:appid` 触发。

#### `POST /api/v1/keys/:appid`

- 只接受白名单内 AppID 和合法 RSA（≥ 2048 位）PEM。
- 已有相同内容时幂等返回；已有不同内容时默认返回 `409 E_KEY_EXISTS`。
- 管理员确认同步时带 `x-wxa-replace-key: 1` 才允许覆盖。
- 原子写入 `0600`，返回完整 SHA-256 和 12 位指纹，不返回私钥内容。

#### `DELETE /api/v1/keys/:appid`

```json
{
  "ok": true,
  "appid": "wx...",
  "keyRemoved": true,
  "keySha256": "删除前完整 SHA-256；文件不存在时为 null"
}
```

- 只允许删除 `keys/<appid>.key`，拒绝符号链接和目录。
- 文件不存在返回 200 且 `keyRemoved: false`，保证幂等。
- 注意：执行器会先校验 AppID 仍在白名单；因此撤销顺序必须是“先删私钥，再移白名单”。

#### `CiKeyStatus`

```ts
interface CiKeyStatus {
  appid: string;
  keyConfigured: boolean;
  keyFingerprint: string | null; // 12 位，仅展示
  keySha256: string | null;      // 完整 SHA-256，用于校验
  allowed: boolean;
  keyError?: string;
}
```

完整 SHA-256 不是秘密；私钥内容仍然不返回。

## 6. 自动发现与同步流程

### 6.1 自动发现

实现方式：

1. `CiSyncService` 在构造、启动、工作台刷新和 `ProjectManager.store.onChange` 时调用 `ensureProjects()`。
2. 已注册项目：检测 `.key`、AppID、完整 SHA-256，补齐/更新 `ci-sync.json`；AppID 或私钥变化时提示重新确认。
3. 未注册项目：不自动写入 `projects.json`；`GET /api/ci/state?candidates=1` 返回工作区扫描候选，工作台只展示，不参与同步。
4. 新项目通过现有 `POST /api/projects` 添加后自动为 `pending`，必须管理员批准。
5. 首次部署（`ci-sync.json` 不存在）时，`WXA_WECHAT_CI_ALLOWED_APPIDS` 中的 AppID 自动为 `approved`，避免升级后三个既有项目掉线。

### 6.2 白名单同步算法

实现为“读取远端 → 处理墓碑 → 增量添加”，不做整表替换：

1. `GET /api/v1/allowlist` 读取远端当前列表。
2. 处理所有撤销墓碑：先 `DELETE /keys/:appid`（如果 `revokeKey`），再 `DELETE /allowlist/:appid`；失败按退避重试。
3. 对每个 `approval=approved` 且没有墓碑的 AppID：若远端列表不含，则 `PUT /allowlist/:appid`。
4. 更新每个项目的 `remoteAllowed`、`allowlistRevision`、`lastSyncAt`。
5. 远端存在但 NAS 未批准的 AppID 只记录漂移错误，**绝不自动清理**。
6. 网络失败记录 `attempts`、`nextRetryAt` 和 `lastError`，重试间隔 `[5s,15s,30s,60s,5m,15m,1h]`。
7. `syncNow()` 单飞：并发调用复用同一个 Promise，避免重复添加。

### 6.3 私钥检测与同步

检测：

- 路径只允许项目根目录下的 `.key/private.<appid>.key` 或 `.key/<appid>.key`。
- 拒绝 `.key` 符号链接、私钥符号链接、目录、超过 `KEY_MAX_BYTES` 的文件。
- 用 `crypto.createPrivateKey` 校验 RSA ≥ 2048 位。
- 计算完整 SHA-256；前端只显示前 12 位，完整哈希仅用于同步确认。

同步：

1. 只有 `approval=approved` 才能执行。
2. 管理员确认时前端传入当前 `expectedKeySha256`；私钥已变化则拒绝发送。
3. 先 `GET /keys/:appid`：
   - 远端 SHA-256 一致：跳过发送（`skipped: true`）；
   - 远端已有不同私钥且未带预期哈希：拒绝，要求刷新状态后重新确认；
   - 否则 `POST /keys/:appid`（带 `x-wxa-replace-key: 1`）。
4. 比较响应中的完整 SHA-256 与本地：
   - 一致：`keyState=synced`，记录时间；
   - 不一致：`keyState=mismatch`，不标记成功。
5. 发送后立即释放 Buffer；日志、审计、API 响应均不含私钥内容。

### 6.4 状态对账

- 工作台“远程 CI”页面每 15 秒静默刷新 `GET /api/ci/state`。
- 单项目“检查”按钮调用 `GET /api/projects/:id/ci/status`，刷新远端白名单和私钥状态。
- 状态映射：本地/远端都有完整 SHA-256 时比较全量；缺失或未检查时 `keyMatch=null`。
- 不自动重新发送私钥；私钥变化只提示管理员重新确认。

### 6.5 删除与撤销

删除项目：

1. `DELETE /api/projects/:id` 默认只删除项目配置和本地 CI 记录，远端白名单和私钥保留。
2. 只有请求体 `revokeRemote: true` 且带 `x-wxa-confirm-flow: admin-ui`、`confirm: true`，才创建墓碑。
3. 若仍有其他已批准项目共用该 AppID，不创建墓碑，避免影响其他项目。
4. 远端失败时墓碑保留并后台重试；不影响删除本地项目。

显式撤销：

1. `POST /api/projects/:id/ci/revoke` 将项目标记 `revoked` 并创建墓碑。
2. 后台先删私钥再移白名单。
3. 管理员可再次批准，批准时会清除墓碑并重新增量添加。

### 6.6 腾讯云重启后的持久化

- 私钥：`./keys:/app/keys` 已存在，重启保留。
- 白名单：新增 `./config:/app/config` 挂载，`allowlist.json` 持久化；重启后无需改 `.env`。
- `.env`：继续保留 `CI_ALLOWED_APPIDS` 作为首次播种和 `CI_ALLOWLIST_MODE=env` 应急回滚。
- 任务：仍在内存，重启不恢复；与现有行为一致，NAS 将未完成任务标为 `interrupted`。

## 7. 代码改造清单

### 7.1 NAS 控制台（已实现）

| 文件 | 改动 |
| --- | --- |
| `packages/console/src/shared/types.ts` | 新增 `CiApproval`、`CiKeyState`、`CiProjectStatus`、`CiRemoteState`、`CiDashboard` |
| `packages/console/src/wechat/projectKey.ts`（新增） | 检测 `.key`、拒绝符号链接/目录/超大文件、校验 RSA、计算完整 SHA-256 |
| `packages/console/src/wechat/CiStateStore.ts`（新增） | `data/ci-sync.json` 原子读写、损坏备份、项目/墓碑/远端状态 CRUD |
| `packages/console/src/wechat/CiSyncService.ts`（新增） | 自动发现、审批、增量白名单同步、墓碑重试、状态对账、私钥同步、审计 |
| `packages/console/src/wechat/WechatCi.ts` | `isAppidAllowed` 支持 NAS 批准模式；`syncKey` 使用 `.key` + 完整 SHA-256；保留一次性授权 |
| `packages/console/src/server/app.ts` | 新增 `/api/ci/state`、`/api/ci/sync`、`ci/status|approve|revoke|sync|key/sync`；扩展 DELETE |
| `packages/console/src/cli.ts` | 实例化 `CiSyncService`，注入 `WechatCi`，启动/停止 |
| `packages/console/web/src/api.ts` | 新增 CI 状态、批准、撤销、同步、私钥同步、删除选项 |
| `packages/console/web/src/components/RemoteCiPanel.vue`（新增） | 统一远程 CI 页面 |
| `packages/console/web/src/App.vue` | 侧栏“远程 CI”入口；删除项目时选择保留/撤销远端授权 |
| `packages/console/web/src/components/ProjectWorkspace.vue` | 删除项目不再单独确认，统一走工作台删除对话框 |

### 7.2 腾讯云执行器（已实现）

| 文件 | 改动 |
| --- | --- |
| `packages/ci-runner/src/allowlist.ts`（新增） | `AllowlistStore`：加载/播种/原子写入/revision/只读 env 模式 |
| `packages/ci-runner/src/config.ts` | 新增 `allowlistFile`、`allowlistMode`；真实模式允许已有 `allowlist.json` 启动 |
| `packages/ci-runner/src/keys.ts` | 依赖 `AllowlistStore`；`status` 返回完整 SHA-256；新增 `remove`；默认拒绝覆盖不同私钥 |
| `packages/ci-runner/src/service.ts` | allowlist 读写、`removeKey`、`keyStatus`、完整哈希 |
| `packages/ci-runner/src/server.ts` | 新增 `GET /allowlist`、`PUT/DELETE /allowlist/:appid`、`GET/POST/DELETE /keys/:appid` |
| `packages/ci-runner/src/protocol.ts` | 扩展 `CiKeyStatus`，新增 allowlist/删除私钥类型 |
| `packages/ci-runner/src/client.ts` | 新增 `getAllowlist`、`addAllowlist`、`removeAllowlist`、`getKey`、`deleteKey`、`installKey` |
| `packages/ci-runner/src/cli.ts` | 创建 `AllowlistStore` 并注入 `KeyStore`/`CiService` |
| `packages/ci-runner/deploy/docker-compose.yml` | 增加 `./config:/app/config` 与 `CI_ALLOWLIST_*` |
| `packages/ci-runner/deploy/tencent-install.sh` | 创建 `config/`，权限 `1000:1000 700` |
| `packages/ci-runner/deploy/tencent-update.sh` | 保留 `config/`；首次写入 allowlist 时保留 `.bak` |
| `packages/ci-runner/deploy/.env.example` | 记录 `CI_ALLOWLIST_MODE`、`CI_ALLOWLIST_FILE` 和播种行为 |

## 8. 配置项

| 变量 | 位置 | 默认 | 说明 |
| --- | --- | --- | --- |
| `WXA_CI_AUTO_SYNC` | NAS | `0` | `1` 启用自动同步；`0` 时仍可手动批准/同步 |
| `WXA_CI_SYNC_INTERVAL_MS` | NAS | `30000` | 自动同步间隔；最小 3 秒 |
| `WXA_WECHAT_CI_ALLOWED_APPIDS` | NAS | 空 | 仅首次部署播种为 `approved`；自动模式下不再作为实时白名单 |
| `CI_ALLOWLIST_FILE` | 腾讯云 | `/app/config/allowlist.json` | 白名单文件 |
| `CI_ALLOWLIST_MODE` | 腾讯云 | `file` | `file` 使用文件；`env` 回退 `.env`（只读，仅回滚） |
| `CI_ALLOWED_APPIDS` | 腾讯云 | 空 | 首次播种；`env` 模式下生效 |

### 8.1 NAS 白名单模式

- `WXA_CI_AUTO_SYNC=0`：`WechatCi.isAppidAllowed` 继续只读 `WXA_WECHAT_CI_ALLOWED_APPIDS`；`CiSyncService` 不自动同步，但工作台仍可手动批准/同步。
- `WXA_CI_AUTO_SYNC=1`：
  - `isAppidAllowed(appid)` = 该项目 `approval=approved` 且没有撤销墓碑；
  - 不再要求管理员手工改 NAS `.env`；
  - 真实预览/上传仍需要工作台一次性授权，远端白名单仍必须包含该 AppID。
- `CiSyncService` 只在 `WXA_CI_AUTO_SYNC=1` 时启动定时器；批准、手动同步等显式操作不受开关限制。

## 9. 数据库/存储迁移方案

### 9.1 迁移顺序

1. **备份**
   - NAS：`docker/.env`、`data/projects.json`、`data/wechat/audit/`、`data/ci-sync.json`（若存在）。
   - 腾讯云：`.env`、`docker-compose.yml`、`keys/` 文件清单（`ls -l`，不读内容）、`config/`（若存在）。
2. **先升级腾讯云**
   - 部署支持 `allowlist.json` 的新镜像。
   - 首次启动从 `CI_ALLOWED_APPIDS` 播种；验证 `GET /api/v1/allowlist` 与旧列表一致。
   - 验证已有私钥、已有任务查询、真实开关均未变化。
3. **再升级 NAS**
   - `ci-sync.json` 首次生成时，把 `WXA_WECHAT_CI_ALLOWED_APPIDS` 中的既有项目标记 `approved`；不自动发送私钥。
   - 新项目一律 `pending`，等待管理员批准。
   - 建议先保持 `WXA_CI_AUTO_SYNC=0`，只用工作台手动批准一个测试项目验证链路。
4. **启用自动同步**
   - 改为 `WXA_CI_AUTO_SYNC=1`，只重建 3300 容器。
   - 观察远端 revision、`lastSyncAt`、`lastError` 和审计。
5. **逐项批准**
   - 新项目显示待授权；管理员逐个批准，可勾选同步私钥。
6. **验证删除撤销**
   - 用测试项目验证远端白名单/私钥撤销，不碰生产项目。

### 9.2 回滚

- NAS：`WXA_CI_AUTO_SYNC=0` 停止自动同步；需要完全回滚时恢复旧镜像。`ci-sync.json` 不影响 `projects.json`，旧版本直接忽略。
- 腾讯云：`CI_ALLOWLIST_MODE=env`，重启执行器；`allowlist.json` 保留但不使用；私钥不动。
- 若白名单写错：从 `allowlist.json.bak` 恢复，或通过 `PUT/DELETE /api/v1/allowlist/:appid` 修正。
- 不删除 `keys/`、`config/`、`tmp/` 任何数据。

### 9.3 可选 SQLite 表结构

当前使用版本化 JSON，数据量很小。如果后续迁移到 SQLite，等价表为：

```sql
CREATE TABLE ci_project_sync (
  project_id TEXT PRIMARY KEY,
  appid TEXT NOT NULL,
  approval TEXT NOT NULL CHECK (approval IN ('pending','approved','revoked')),
  approved_at TEXT,
  approved_by TEXT,
  revoked_at TEXT,
  local_key_path TEXT,
  local_key_sha256 TEXT,
  remote_key_sha256 TEXT,
  remote_key_fingerprint TEXT,
  remote_allowed INTEGER,
  allowlist_revision INTEGER,
  key_state TEXT NOT NULL,
  last_sync_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE ci_tombstone (
  appid TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  revoked_by TEXT,
  allowlist_removed INTEGER NOT NULL DEFAULT 0,
  key_removed INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT
);

CREATE TABLE ci_remote_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  url TEXT,
  reachable INTEGER,
  allowlist_revision INTEGER,
  allowlist_count INTEGER,
  last_sync_at TEXT,
  last_error TEXT,
  next_retry_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
```

迁移时用一次性脚本从 `ci-sync.json` 导入；不改变 API。

## 10. 测试计划

### 10.1 已完成的自动化测试

新增 `tests/integration/ciAllowlist.test.ts`：

- Bearer Token 覆盖 GET/PUT/DELETE allowlist，错误 Token 一律 401。
- 运行时添加/移除立即生效、revision 递增、重复添加幂等、落盘 0600、保留 `.bak`。
- 重启后从 `allowlist.json` 恢复，不依赖 `CI_ALLOWED_APPIDS`。
- 新增白名单后无需重启即可安装私钥；返回完整 SHA-256；默认拒绝覆盖不同私钥。
- `CI_ALLOWLIST_MODE=env` 只读回滚。
- 删除最后一个 AppID 且 `CI_ALLOW_REAL=1` 返回 `409 E_ALLOWLIST_EMPTY`。

新增 `tests/integration/ciSync.test.ts`：

- 新项目默认待批准；批准后自动加入白名单并同步私钥。
- 增量同步不清理远端未知 AppID，只记录漂移。
- 远端不可达记录失败、attempts、nextRetryAt，后续重试。
- 私钥一致跳过；本地变化后必须重新确认；远端不同私钥默认拒绝覆盖。
- 未批准 AppID 无法通过 `WechatCi` 真实操作门禁。
- 删除项目默认保留远端授权；显式撤销才删除白名单和私钥。
- 多项目 legacy 引导、并发同步单飞、重复同步不产生重复 AppID。
- 工作台 API 无管理员确认头返回 403 / 无 confirm 返回 400；响应不含私钥内容。

### 10.2 回归测试

以下既有套件保持通过：

```bash
corepack pnpm exec vitest run tests/integration/ciRunnerCore.test.ts
corepack pnpm exec vitest run tests/integration/ciRunnerServer.test.ts
corepack pnpm exec vitest run tests/integration/wechatCi.test.ts
corepack pnpm exec vitest run tests/integration/wechatRemote.test.ts
corepack pnpm exec vitest run tests/integration/consoleServer.test.ts
corepack pnpm exec vitest run tests/integration/mcpServer.test.ts
```

构建校验：

```bash
corepack pnpm exec tsc --noEmit -p tsconfig.json
corepack pnpm --filter @open-wxa/wxa-console build
corepack pnpm --filter @open-wxa/wxa-ci-runner build
```

不执行真实微信上传；远程集成使用本地模拟执行器。

### 10.3 验收场景对照

| 场景 | 覆盖方式 |
| --- | --- |
| 新项目被发现并待授权 | `CiSyncService` 新项目测试 |
| 首次批准并同步白名单 | `approve` 测试 |
| 白名单自动同步 | 增量同步测试 |
| 网络中断重试 | 死端口 + attempts/nextRetryAt |
| 腾讯云重启恢复 | allowlist 持久化重启测试 |
| 首次私钥同步 | `approve({syncKey:true})` |
| 指纹一致 | `skipped: true` |
| 私钥变化重新确认 | expectedKeySha256 测试 |
| 未授权 AppID 被拒绝 | `WechatCi` 门禁 + 执行器 403 |
| 多项目并发/重复同步 | legacy 三项目 + `Promise.all(syncNow)` |
| 删除/撤销 | 默认保留 + 显式撤销测试 |
| 既有三个常规小程序 | legacy 引导测试 |

## 11. 发布与验收

### 11.1 发布顺序

1. 腾讯云：先备份，再升级支持 `allowlist.json` 的镜像；`CI_ALLOWLIST_MODE=file`，首次从 `.env` 播种，验证旧列表不变。
2. NAS：备份 `docker/.env`、`data/projects.json`；部署新控制台，先保持 `WXA_CI_AUTO_SYNC=0`。
3. 工作台“远程 CI”页检查三个既有项目：批准状态、私钥 SHA-256、远端白名单；只做“检查/同步配置”，不自动发送私钥。
4. 需要时对单个项目点击“同步私钥”，确认指纹一致。
5. 确认无误后设置 `WXA_CI_AUTO_SYNC=1`，只重建 3300 容器。
6. 验证新项目、私钥同步、哈希不一致、删除撤销四类场景。

### 11.2 验收标准

- 新项目添加后自动出现在待授权列表，未批准前远端白名单不变。
- 批准后 30 秒内远端白名单包含 AppID；执行器无需重启。
- 勾选同步私钥后，远端 `keySha256` 与 NAS 完整 SHA-256 一致。
- 私钥不匹配时状态为 `mismatch`，不显示成功，不允许上传。
- 删除最后一个使用该 AppID 的项目后，远端白名单和私钥被撤销；共用 AppID 不受影响。
- 腾讯云重启后 `GET /api/v1/allowlist` 和 `keys/` 保持不变。
- 真实预览/上传仍需要工作台一次性授权；MCP 不能批准或撤销。
- 现有 3300 项目、端口、数据、浏览器连接不变。

## 12. 未决事项（需管理员确认）

1. **游戏项目支持**：`nuodong-jiantou-xiaochu` 是 `compileType: "game"`，只有 `game.json`。是否允许控制台注册游戏项目，并在 CI 中使用 `miniprogram-ci` 的 `miniGame` 类型？这会影响 `parseProject`、`validateProject`、预览 worker，建议单独做一个“游戏项目支持”子任务，不和 CI 同步混在一起。
2. **自动注册 vs 候选**：当前只把未注册项目列为候选，不自动写入项目列表；如需“发现即注册”，需要后续单独实现。
3. **白名单删除策略**：默认增量添加，不自动清理远端未知 AppID；只有撤销/删除项目才移除。是否需要对“远端存在但 NAS 无对应项目”的 AppID 做定期清理？建议只在状态页提示，不自动删。
4. **批准粒度**：一次“批准”可以同时完成白名单和私钥同步，但私钥同步仍是显式勾选项。是否要求私钥同步单独再确认一次？建议保持一次确认 + 明确勾选。
5. **存储选型**：推荐继续用版本化 JSON；如果要求 SQLite，按 9.3 表结构实施。

## 13. 第一阶段遗留操作（需在腾讯云/NAS 主机执行）

以下是恢复四个 AppID 同步入口所需的人工步骤。执行前先备份；不要读取或输出私钥内容。

### 13.1 腾讯云

```bash
# 备份
sudo cp -a /data/wechat-ci-runner/.env /data/wechat-ci-runner/.env.bak-$(date +%Y%m%d-%H%M%S)
sudo cp -a /data/wechat-ci-runner/docker-compose.yml /data/wechat-ci-runner/docker-compose.yml.bak-$(date +%Y%m%d-%H%M%S)

# 追加四个 AppID（保留原有值，去重）
sudo sed -i 's/^CI_ALLOWED_APPIDS=.*/CI_ALLOWED_APPIDS=wxc96fdd7b4ef966bb,wx843ce596d3d7679f,wx7b4fa102160f5890,wxc5e9a22483412a1c/' /data/wechat-ci-runner/.env

# 只重建执行器
sudo docker compose --project-directory /data/wechat-ci-runner --env-file /data/wechat-ci-runner/.env \
  -f /data/wechat-ci-runner/docker-compose.yml up -d

# 验证（Token 从 .env 读取，不打印）
TOKEN=$(sudo sed -n 's/^CI_RUNNER_TOKEN=//p' /data/wechat-ci-runner/.env | tail -1)
for a in wxc96fdd7b4ef966bb wx843ce596d3d7679f wx7b4fa102160f5890 wxc5e9a22483412a1c; do
  curl -fsS -H "Authorization: Bearer $TOKEN" "http://100.97.35.0:8310/api/v1/status?appid=$a"
  echo
done
```

预期：四个 `key.allowed` 均为 `true`；`wx843`、`wx7b`、`wxc5e9` 的 `keyConfigured` 仍为 `false`，需要工作台确认同步私钥。

### 13.2 NAS

```bash
# 备份
cp -a /path/to/wxa-runner/docker/.env /path/to/wxa-runner/docker/.env.bak-$(date +%Y%m%d-%H%M%S)

# 确认已包含四个 AppID
grep '^WXA_WECHAT_CI_ALLOWED_APPIDS=' /path/to/wxa-runner/docker/.env

# 只重建 3300 服务，不动 browser-hub 和数据卷
cd /path/to/wxa-runner
docker compose -f docker/docker-compose.yml --env-file docker/.env up -d --no-deps miniprogram-preview
```

验证：`GET /api/projects` 仍是原有项目；`GET /api/projects/<id>/wechat/status` 中 `appidAllowed=true`；远端 `allowed=true`；私钥未配置的项目显示同步按钮。

### 13.3 已知阻塞

- 当前 Codeg 运行容器没有 Docker CLI/socket，也没有腾讯云 SSH 凭据，因此上述重建无法在本会话直接执行。
- 腾讯云 `.env` 尚未加入 `wx7b4fa102160f5890`、`wxc5e9a22483412a1c`；NAS 运行容器尚未加载新 `.env`。
- `nuodong-jiantou-xiaochu` 未注册，且游戏项目支持未实现；即使白名单就绪，也不能在当前控制台完成项目级验收。
