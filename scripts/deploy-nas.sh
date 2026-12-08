#!/usr/bin/env bash
# 在飞牛 NAS 宿主机上构建并启动 miniprogram-preview。
# 用法：
#   ./scripts/deploy-nas.sh                 # 首次/常规部署
#   PULL=1 ./scripts/deploy-nas.sh          # 拉取最新代码后重建
#   NO_BUILD=1 ./scripts/deploy-nas.sh      # 只重启，不重建
#
# 兼容：
#   - 现有 docker/.env 不会被重置成默认 /vol1 路径：未显式传入的变量保留 .env 原值。
#   - 存在 docker/docker-compose.override.yml 或 docker/compose.override.yml 时自动叠加，
#     保留 NAS 上的固定数据目录、外部基础库/私钥挂载等配置。
# 前置：NAS 已安装 Docker + Compose v2；browser-hub 已运行并加入 browser-hub-net。
# 本脚本不挂载 Docker Socket、不修改 Codeg 容器、不发布镜像、不删除数据卷。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# 这些变量只有“显式设置且非空”时才覆盖 .env；否则保留 .env 现有值。
DEFAULT_WORKSPACE_DIR="/vol1/1000/miniprograms"
DEFAULT_BASELIB_DIR="/vol1/1000/wxa-baselib"
DEFAULT_WECHAT_KEYS_DIR="/vol1/1000/wxa-wechat-keys"
DEFAULT_PUBLIC_HOST="10.0.0.248"
DEFAULT_PORT_RANGE="3400-3419"

NO_BUILD="${NO_BUILD:-0}"
PULL="${PULL:-0}"

command -v docker >/dev/null || { echo "缺少 docker，请先在 NAS 安装 Docker"; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "缺少 docker compose v2"; exit 1; }

if [ ! -f docker/.env ]; then
  cp docker/.env.example docker/.env
fi

# 合并 .env：显式环境变量 > 现有 .env > 默认值；现有自定义路径不会被覆盖。
python3 - "$ROOT/docker/.env" "$DEFAULT_WORKSPACE_DIR" "$DEFAULT_BASELIB_DIR" "$DEFAULT_WECHAT_KEYS_DIR" "$DEFAULT_PUBLIC_HOST" "$DEFAULT_PORT_RANGE" <<'PY'
import os, sys
from pathlib import Path

file = Path(sys.argv[1])
defaults = {
    'WORKSPACE_DIR': sys.argv[2],
    'BASELIB_DIR': sys.argv[3],
    'WECHAT_KEYS_DIR': sys.argv[4],
    'WXA_CONSOLE_BIND': '0.0.0.0',
    'WXA_CONSOLE_PUBLIC_HOST': sys.argv[5],
    'WXA_CONSOLE_PORT_RANGE': sys.argv[6],
    'BROWSER_HUB_NETWORK': 'browser-hub-net',
    'WXA_BROWSER_HUB_HOST': 'browser-hub',
    'WXA_BROWSER_HUB_PORT': '9222',
    'WXA_CDP_HOST': 'miniprogram-preview',
}
optional = ['WXA_CDP_URL', 'WXA_CONSOLE_TOKEN', 'WXA_WECHAT_CI_MODE', 'WXA_WECHAT_CI_ENABLE',
            'WXA_WECHAT_CI_REMOTE_URL', 'WXA_WECHAT_CI_REMOTE_TOKEN', 'WXA_WECHAT_CI_CONFIRM_TOKEN',
            'WXA_WECHAT_CI_ALLOWED_APPIDS', 'WXA_WECHAT_CI_REMOTE_TIMEOUT_MS']

explicit = {k: (os.environ.get(k) or None) for k in list(defaults) + optional}
existing = {}
for line in file.read_text().splitlines():
    if '=' in line and not line.lstrip().startswith('#'):
        key = line.split('=', 1)[0].strip()
        existing[key] = line.split('=', 1)[1]

out, seen = [], set()
for line in file.read_text().splitlines():
    key = line.split('=', 1)[0].strip() if ('=' in line and not line.lstrip().startswith('#')) else None
    if key in defaults:
        seen.add(key)
        out.append(f'{key}={explicit[key] or existing.get(key) or defaults[key]}')
    else:
        out.append(line)
for key, value in defaults.items():
    if key not in seen:
        out.append(f'{key}={explicit[key] or value}')
for key in optional:
    if explicit[key]:
        out = [line for line in out if not line.startswith(key + '=')]
        out.append(f'{key}={explicit[key]}')
file.write_text('\n'.join(out) + '\n')
PY

# 读取合并后的 .env 供本地检查/提示使用（不执行其中内容）。
eval "$(python3 - "$ROOT/docker/.env" <<'PY'
import shlex, sys
from pathlib import Path
want = ['WORKSPACE_DIR','BASELIB_DIR','WECHAT_KEYS_DIR','WXA_CONSOLE_BIND','WXA_CONSOLE_PUBLIC_HOST',
        'WXA_CONSOLE_PORT_RANGE','BROWSER_HUB_NETWORK','WXA_BROWSER_HUB_HOST','WXA_BROWSER_HUB_PORT',
        'WXA_CDP_HOST','WXA_CDP_URL','WXA_CONSOLE_TOKEN']
vals = {}
for line in Path(sys.argv[1]).read_text().splitlines():
    if '=' in line and not line.lstrip().startswith('#'):
        k = line.split('=', 1)[0].strip()
        if k in want:
            vals[k] = line.split('=', 1)[1]
for k in want:
    print(f'{k}={shlex.quote(vals.get(k, ""))}')
PY
)"

for dir in "$WORKSPACE_DIR" "$BASELIB_DIR"; do
  [ -d "$dir" ] || { echo "目录不存在：$dir"; exit 1; }
done
if ! find "$BASELIB_DIR" -maxdepth 1 -name '*.wxvpkg' -print -quit | grep -q .; then
  echo "警告：$BASELIB_DIR 里没有 .wxvpkg；项目启动时会提示找不到基础库。"
fi
mkdir -p "$WECHAT_KEYS_DIR"

if ! docker network inspect "$BROWSER_HUB_NETWORK" >/dev/null 2>&1; then
  echo "缺少 Docker 网络 $BROWSER_HUB_NETWORK。请先创建并接入 browser-hub："
  echo "  docker network create $BROWSER_HUB_NETWORK"
  echo "  docker network connect $BROWSER_HUB_NETWORK browser-hub"
  exit 1
fi
if ! docker network inspect "$BROWSER_HUB_NETWORK" --format '{{range .Containers}}{{.Name}} {{end}}' | grep -q 'browser-hub'; then
  echo "警告：$BROWSER_HUB_NETWORK 里没有看到 browser-hub；预览仍可用，调试/截图会失败。"
fi

COMPOSE=(docker compose -f docker/docker-compose.yml)
for f in docker/docker-compose.override.yml docker/compose.override.yml; do
  if [ -f "$f" ]; then
    COMPOSE+=(-f "$f")
    echo "叠加配置文件：$f（保留数据目录/挂载等 NAS 配置）"
  fi
done
COMPOSE+=(--env-file docker/.env)

echo "工作区（只读）：$WORKSPACE_DIR"
echo "基础库（只读）：$BASELIB_DIR"
echo "微信私钥（只读）：$WECHAT_KEYS_DIR"
echo "browser-hub：$WXA_BROWSER_HUB_HOST:$WXA_BROWSER_HUB_PORT；WXA_CDP_HOST=$WXA_CDP_HOST"
echo "预览端口：$WXA_CONSOLE_PORT_RANGE"
echo "对外地址：http://$WXA_CONSOLE_PUBLIC_HOST:3300/（预览 http://$WXA_CONSOLE_PUBLIC_HOST:<端口>/）"

if [ "$PULL" = "1" ]; then
  echo "更新代码：git pull --ff-only"
  git -C "$ROOT" pull --ff-only
fi

if [ "$NO_BUILD" = "1" ]; then
  "${COMPOSE[@]}" up -d
else
  "${COMPOSE[@]}" build --pull
  "${COMPOSE[@]}" up -d
fi

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3300/api/health}"
echo "等待健康检查（$HEALTH_URL）…"
HEALTH_JSON=""
for i in $(seq 1 60); do
  if HEALTH_JSON="$(curl -fsS "$HEALTH_URL" 2>/dev/null)"; then
    break
  fi
  HEALTH_JSON=""
  sleep 2
done

if [ -z "$HEALTH_JSON" ]; then
  echo "健康检查超时。请运行：docker logs --tail=100 miniprogram-preview"
  exit 1
fi

# 启动验收：后台可用、基础库可用为硬性条件；公共浏览器不可达只告警（预览仍可用）
if ! python3 - "$HEALTH_JSON" <<'PY'
import json, sys
health = json.loads(sys.argv[1])
print('健康检查：', json.dumps(health, ensure_ascii=False))
problems, warnings = [], []
if not health.get('ok'):
    problems.append('后台 /api/health 未返回 ok')
if not (health.get('baseLib') or {}).get('available'):
    problems.append('没有兼容的微信基础库（检查 BASELIB_DIR/*.wxvpkg 或解包）')
browser = health.get('browser') or {}
if not browser.get('ok'):
    warnings.append('公共浏览器不可达：' + str(browser.get('error') or '未知原因') + '；预览仍可用，调试/截图将失败')
for warn in warnings:
    print('警告：' + warn)
if problems:
    for problem in problems:
        print('失败：' + problem)
    sys.exit(1)
print('启动验收通过。')
PY
then
  echo "启动验收未通过，请修复后重试：docker logs --tail=100 miniprogram-preview"
  exit 1
fi

echo "管理后台：http://$WXA_CONSOLE_PUBLIC_HOST:3300/"
echo "查看日志：docker logs -f miniprogram-preview"
exit 0
