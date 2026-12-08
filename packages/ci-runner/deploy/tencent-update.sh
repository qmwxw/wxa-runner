#!/usr/bin/env bash
# 腾讯云增量更新。保留现有 .env、keys、data、jobs、logs。
set -euo pipefail

ROOT="${CI_ROOT:-/opt/wechat-ci-runner}"
SOURCE="${CI_SOURCE_DIR:-$ROOT/source}"
ENV_FILE="$ROOT/.env"
COMPOSE="$SOURCE/packages/ci-runner/docker/docker-compose.yml"

[ "$(id -u)" = "0" ] || { echo "请用 root 执行"; exit 1; }
[ -f "$ENV_FILE" ] || { echo "缺少 $ENV_FILE，请先运行 tencent-install.sh"; exit 1; }
[ -f "$COMPOSE" ] || { echo "缺少 $COMPOSE"; exit 1; }

echo "更新源码：$SOURCE"
git -C "$SOURCE" pull --ff-only
chown -R 1000:1000 "$ROOT/data" "$ROOT/jobs" "$ROOT/logs"
chmod 700 "$ROOT/keys"

docker compose --env-file "$ENV_FILE" -f "$COMPOSE" up -d --build
for _ in $(seq 1 30); do
  if curl -fsS "http://100.97.35.0:8310/health" >/dev/null 2>&1; then
    echo "更新完成，健康检查通过。"
    exit 0
  fi
  sleep 2
done
echo "健康检查超时，请运行：docker logs --tail=100 wechat-ci-runner"
exit 1
