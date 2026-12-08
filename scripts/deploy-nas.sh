#!/usr/bin/env bash
# 在飞牛 NAS 宿主机上构建并启动 miniprogram-preview。
# 用法：
#   sudo WORKSPACE_DIR=/vol1/1000/miniprograms \
#        BASELIB_DIR=/vol1/1000/wxa-baselib \
#        WECHAT_KEYS_DIR=/vol1/1000/wxa-wechat-keys \
#        ./scripts/deploy-nas.sh
#
# 前置：NAS 已安装 Docker + Compose v2；browser-hub 已运行并加入 browser-hub-net。
# 本脚本不挂载 Docker Socket、不修改 Codeg 容器、不发布镜像。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

WORKSPACE_DIR="${WORKSPACE_DIR:-/vol1/1000/miniprograms}"
BASELIB_DIR="${BASELIB_DIR:-/vol1/1000/wxa-baselib}"
WECHAT_KEYS_DIR="${WECHAT_KEYS_DIR:-/vol1/1000/wxa-wechat-keys}"
BROWSER_HUB_NETWORK="${BROWSER_HUB_NETWORK:-browser-hub-net}"
WXA_CONSOLE_BIND="${WXA_CONSOLE_BIND:-0.0.0.0}"
WXA_CDP_HOST="${WXA_CDP_HOST:-miniprogram-preview}"
WXA_BROWSER_HUB_HOST="${WXA_BROWSER_HUB_HOST:-browser-hub}"
WXA_BROWSER_HUB_PORT="${WXA_BROWSER_HUB_PORT:-9222}"
WXA_CONSOLE_TOKEN="${WXA_CONSOLE_TOKEN:-}"
WXA_CONSOLE_PUBLIC_HOST="${WXA_CONSOLE_PUBLIC_HOST:-}"
NO_BUILD="${NO_BUILD:-0}"
PULL="${PULL:-0}"
export WORKSPACE_DIR BASELIB_DIR WECHAT_KEYS_DIR BROWSER_HUB_NETWORK WXA_CONSOLE_BIND WXA_CONSOLE_PUBLIC_HOST

command -v docker >/dev/null || { echo "缺少 docker，请先在 NAS 安装 Docker"; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "缺少 docker compose v2"; exit 1; }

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

if [ ! -f docker/.env ]; then
  cp docker/.env.example docker/.env
fi
python3 - "$ROOT/docker/.env" <<'PY'
import sys
from pathlib import Path
file = Path(sys.argv[1])
values = {
    'WORKSPACE_DIR': __import__('os').environ.get('WORKSPACE_DIR', '/vol1/1000/miniprograms'),
    'BASELIB_DIR': __import__('os').environ.get('BASELIB_DIR', '/vol1/1000/wxa-baselib'),
    'WECHAT_KEYS_DIR': __import__('os').environ.get('WECHAT_KEYS_DIR', '/vol1/1000/wxa-wechat-keys'),
    'WXA_CONSOLE_BIND': __import__('os').environ.get('WXA_CONSOLE_BIND', '0.0.0.0'),
    'WXA_CONSOLE_PUBLIC_HOST': __import__('os').environ.get('WXA_CONSOLE_PUBLIC_HOST', ''),
    'BROWSER_HUB_NETWORK': __import__('os').environ.get('BROWSER_HUB_NETWORK', 'browser-hub-net'),
    'WXA_BROWSER_HUB_HOST': __import__('os').environ.get('WXA_BROWSER_HUB_HOST', 'browser-hub'),
    'WXA_BROWSER_HUB_PORT': __import__('os').environ.get('WXA_BROWSER_HUB_PORT', '9222'),
    'WXA_CDP_HOST': __import__('os').environ.get('WXA_CDP_HOST', 'miniprogram-preview'),
}
lines = file.read_text().splitlines()
out = []
seen = set()
for line in lines:
    key = line.split('=', 1)[0].strip()
    if key in values:
        seen.add(key)
        out.append(f'{key}={values[key]}')
    else:
        out.append(line)
for key, value in values.items():
    if key not in seen:
        out.append(f'{key}={value}')
if __import__('os').environ.get('WXA_CONSOLE_TOKEN'):
    out = [line for line in out if not line.startswith('WXA_CONSOLE_TOKEN=')]
    out.append(f"WXA_CONSOLE_TOKEN={__import__('os').environ['WXA_CONSOLE_TOKEN']}")
file.write_text('\n'.join(out) + '\n')
PY

echo "工作区（只读）：$WORKSPACE_DIR"
echo "基础库（只读）：$BASELIB_DIR"
echo "微信私钥（只读）：$WECHAT_KEYS_DIR"
echo "browser-hub：$WXA_BROWSER_HUB_HOST:$WXA_BROWSER_HUB_PORT；WXA_CDP_HOST=$WXA_CDP_HOST"
if [ -n "$WXA_CONSOLE_PUBLIC_HOST" ]; then
  echo "预览地址主机：$WXA_CONSOLE_PUBLIC_HOST（返回给用户的预览地址将使用它）"
else
  echo "预览地址主机：按访问 Host 推断；如需固定为局域网 IP，请设置 WXA_CONSOLE_PUBLIC_HOST=<NAS-IP>"
fi

if [ "$PULL" = "1" ]; then
  echo "更新代码：git pull --ff-only"
  git -C "$ROOT" pull --ff-only
fi

if [ "$NO_BUILD" = "1" ]; then
  docker compose -f docker/docker-compose.yml --env-file docker/.env up -d
else
  docker compose -f docker/docker-compose.yml --env-file docker/.env build --pull
  docker compose -f docker/docker-compose.yml --env-file docker/.env up -d
fi

echo "等待健康检查…"
HEALTH_JSON=""
for i in $(seq 1 60); do
  if HEALTH_JSON="$(curl -fsS "http://127.0.0.1:3300/api/health" 2>/dev/null)"; then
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
problems = []
warnings = []
if not health.get('ok'):
    problems.append('后台 /api/health 未返回 ok')
base = health.get('baseLib') or {}
if not base.get('available'):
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

echo "管理后台：http://<NAS-IP>:3300/"
echo "查看日志：docker logs -f miniprogram-preview"
exit 0