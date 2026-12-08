#!/usr/bin/env bash
# 腾讯云首次部署。默认根目录 /opt/wechat-ci-runner，源码 /opt/wechat-ci-runner/source。
# 不覆盖已有 .env，不打印 Token，不修改 Caddy/企微容器。
set -euo pipefail

ROOT="${CI_ROOT:-/opt/wechat-ci-runner}"
SOURCE="${CI_SOURCE_DIR:-$ROOT/source}"
ENV_FILE="$ROOT/.env"
COMPOSE="$SOURCE/packages/ci-runner/docker/docker-compose.yml"

[ "$(id -u)" = "0" ] || { echo "请用 root 执行（需要创建目录和 chown）"; exit 1; }
[ -f "$COMPOSE" ] || { echo "缺少 $COMPOSE；请先把仓库放到 $SOURCE"; exit 1; }

mkdir -p "$ROOT/data" "$ROOT/jobs" "$ROOT/logs" "$ROOT/keys"
chown -R 1000:1000 "$ROOT/data" "$ROOT/jobs" "$ROOT/logs"
chmod 700 "$ROOT/keys"

if [ ! -f "$ENV_FILE" ]; then
  cp "$SOURCE/packages/ci-runner/docker/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "已生成 $ENV_FILE。请先设置 CI_RUNNER_TOKEN 和 CI_ALLOWED_APPIDS，再重新运行。"
  exit 1
fi
chmod 600 "$ENV_FILE"
if ! grep -q '^CI_RUNNER_TOKEN=.\{16,\}' "$ENV_FILE"; then
  echo "$ENV_FILE 里的 CI_RUNNER_TOKEN 缺失或少于 16 个字符，请先配置。"
  exit 1
fi

docker compose --env-file "$ENV_FILE" -f "$COMPOSE" up -d --build
for _ in $(seq 1 30); do
  if curl -fsS "http://100.97.35.0:8310/health" >/dev/null 2>&1; then
    echo "wechat-ci-runner 健康检查通过。"
    exit 0
  fi
  sleep 2
done
echo "健康检查超时，请运行：docker logs --tail=100 wechat-ci-runner"
exit 1
