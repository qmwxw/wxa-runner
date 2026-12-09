#!/usr/bin/env bash
# 腾讯云首次部署。根目录 /data/wechat-ci-runner，源码 /data/wechat-ci-runner/source。
# 不覆盖已有 .env，不打印 Token，不修改 Caddy/企微/其他容器。
set -euo pipefail

ROOT="${CI_ROOT:-/data/wechat-ci-runner}"
SOURCE="${CI_SOURCE_DIR:-$ROOT/source}"
REPO="${CI_REPO:-https://github.com/qmwxw/wxa-runner.git}"
BRANCH="${CI_BRANCH:-develop}"
ENV_FILE="$ROOT/.env"
COMPOSE="$ROOT/docker-compose.yml"

[ "$(id -u)" = "0" ] || { echo "请用 root 执行（需要创建目录和调整 keys/tmp 属主）"; exit 1; }
command -v git >/dev/null || { echo "缺少 git"; exit 1; }
command -v docker >/dev/null || { echo "缺少 docker"; exit 1; }

mkdir -p "$ROOT" "$ROOT/keys" "$ROOT/tmp" "$ROOT/config"
if [ ! -d "$SOURCE/.git" ]; then
  git clone --branch "$BRANCH" --depth 1 "$REPO" "$SOURCE"
else
  git -C "$SOURCE" fetch origin "$BRANCH"
  git -C "$SOURCE" checkout "$BRANCH"
  git -C "$SOURCE" pull --ff-only
fi

install -m 644 "$SOURCE/packages/ci-runner/deploy/docker-compose.yml" "$COMPOSE"
install -m 755 "$SOURCE/packages/ci-runner/deploy/tencent-update.sh" "$ROOT/update.sh"

if [ ! -f "$ENV_FILE" ]; then
  install -m 600 "$SOURCE/packages/ci-runner/deploy/.env.example" "$ENV_FILE"
  TOKEN="$(openssl rand -hex 32)"
  sed -i "s|^CI_RUNNER_TOKEN=.*|CI_RUNNER_TOKEN=$TOKEN|" "$ENV_FILE"
  unset TOKEN
  echo "已生成 $ENV_FILE（CI_RUNNER_TOKEN 未显示）。"
  echo "请设置 CI_ALLOWED_APPIDS 后重新运行本脚本。"
  exit 1
fi
chmod 600 "$ENV_FILE"
if ! grep -Eq '^CI_RUNNER_TOKEN=.{16,}$' "$ENV_FILE"; then
  echo "$ENV_FILE 里的 CI_RUNNER_TOKEN 缺失或少于 16 个字符，请先配置。"
  exit 1
fi

# 非 root 容器 UID 1000 必须能读写 tmp 和 keys（管理员同步私钥）；目录 700，私钥文件 600。
chown -R 1000:1000 "$ROOT/keys" "$ROOT/tmp" "$ROOT/config"
find "$ROOT/keys" -type d -exec chmod 700 {} +
find "$ROOT/keys" -type f -name '*.key' -exec chmod 600 {} +
chmod 700 "$ROOT/tmp" "$ROOT/config"

docker compose --project-directory "$ROOT" --env-file "$ENV_FILE" -f "$COMPOSE" up -d --build
for _ in $(seq 1 60); do
  if curl -fsS "http://100.97.35.0:8310/health" >/dev/null 2>&1; then
    echo "wechat-ci-runner 健康检查通过。"
    exit 0
  fi
  sleep 2
done
echo "健康检查超时，请运行：docker logs --tail=100 wechat-ci-runner"
exit 1
