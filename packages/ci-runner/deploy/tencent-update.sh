#!/usr/bin/env bash
# 腾讯云一键更新。保留 .env、keys、tmp；重新拉取源码并重建执行器镜像。
set -euo pipefail

ROOT="${CI_ROOT:-/data/wechat-ci-runner}"
SOURCE="${CI_SOURCE_DIR:-$ROOT/source}"
ENV_FILE="$ROOT/.env"
COMPOSE="$ROOT/docker-compose.yml"
BRANCH="${CI_BRANCH:-develop}"

[ "$(id -u)" = "0" ] || { echo "请用 root 执行"; exit 1; }
[ -f "$ENV_FILE" ] || { echo "缺少 $ENV_FILE，请先运行 tencent-install.sh"; exit 1; }
[ -d "$SOURCE/.git" ] || { echo "缺少源码目录 $SOURCE"; exit 1; }

echo "更新源码：$SOURCE ($BRANCH)"
git -C "$SOURCE" fetch origin "$BRANCH"
git -C "$SOURCE" checkout "$BRANCH"
git -C "$SOURCE" pull --ff-only

install -m 644 "$SOURCE/packages/ci-runner/deploy/docker-compose.yml" "$COMPOSE"
install -m 755 "$SOURCE/packages/ci-runner/deploy/tencent-update.sh" "$ROOT/update.sh.new"
mv -f "$ROOT/update.sh.new" "$ROOT/update.sh"

mkdir -p "$ROOT/keys" "$ROOT/tmp" "$ROOT/config"
chown -R 1000:1000 "$ROOT/keys" "$ROOT/tmp" "$ROOT/config"
find "$ROOT/keys" -type d -exec chmod 700 {} +
find "$ROOT/keys" -type f -name '*.key' -exec chmod 600 {} +
chmod 700 "$ROOT/tmp" "$ROOT/config"

docker compose --project-directory "$ROOT" --env-file "$ENV_FILE" -f "$COMPOSE" up -d --build
for _ in $(seq 1 60); do
  if curl -fsS "http://100.97.35.0:8310/health" >/dev/null 2>&1; then
    echo "更新完成，健康检查通过。"
    exit 0
  fi
  sleep 2
done
echo "健康检查超时，请运行：docker logs --tail=100 wechat-ci-runner"
exit 1
