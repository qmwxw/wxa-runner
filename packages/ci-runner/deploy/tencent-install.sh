#!/usr/bin/env bash
# 腾讯云首次部署。根目录 /data/wechat-ci-runner，源码 /data/wechat-ci-runner/source。
# 不覆盖已有 .env，不打印 Token，不修改 Caddy/企微/其他容器。
# 不修改已有私钥、Token、白名单内容；权限只按镜像实际运行 UID/GID 校正属主和权限位。
set -euo pipefail

ROOT="${CI_ROOT:-/data/wechat-ci-runner}"
SOURCE="${CI_SOURCE_DIR:-$ROOT/source}"
REPO="${CI_REPO:-https://github.com/qmwxw/wxa-runner.git}"
BRANCH="${CI_BRANCH:-develop}"
ENV_FILE="$ROOT/.env"
COMPOSE="$ROOT/docker-compose.yml"
COMPOSE_PREV="$ROOT/docker-compose.yml.prev"
LIB="$ROOT/deploy-lib.sh"

[ "$(id -u)" = "0" ] || { echo "请用 root 执行（需要创建目录和调整 keys/tmp/config 属主）"; exit 1; }
command -v git >/dev/null || { echo "缺少 git"; exit 1; }
command -v docker >/dev/null || { echo "缺少 docker"; exit 1; }
command -v curl >/dev/null || { echo "缺少 curl（健康检查需要）"; exit 1; }

mkdir -p "$ROOT" "$ROOT/keys" "$ROOT/tmp" "$ROOT/config"
if [ ! -d "$SOURCE/.git" ]; then
  git clone --branch "$BRANCH" --depth 1 "$REPO" "$SOURCE"
else
  git -C "$SOURCE" fetch origin "$BRANCH"
  git -C "$SOURCE" checkout "$BRANCH"
  git -C "$SOURCE" pull --ff-only
fi

# 保留旧 compose，健康检查失败时可回滚。
if [ -f "$COMPOSE" ]; then
  cp -p "$COMPOSE" "$COMPOSE_PREV"
fi
install -m 644 "$SOURCE/packages/ci-runner/deploy/docker-compose.yml" "$COMPOSE"
install -m 755 "$SOURCE/packages/ci-runner/deploy/tencent-update.sh" "$ROOT/update.sh"
install -m 755 "$SOURCE/packages/ci-runner/deploy/lib.sh" "$LIB"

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

# shellcheck source=lib.sh
. "$LIB"
WXA_COMPOSE=(docker compose --project-directory "$ROOT" --env-file "$ENV_FILE" -f "$COMPOSE")

# 先构建，再按新镜像的真实运行用户校正宿主机目录并做写权限预检；
# 预检失败时不会启动新容器，旧容器继续运行。
capture_previous_state
echo "构建执行器镜像…"
"${WXA_COMPOSE[@]}" build
COMPOSE_USER="$(compose_user "$ROOT" "$ENV_FILE" "$COMPOSE")"
if ! detect_runtime_ids "$RUNNER_IMAGE" "${COMPOSE_USER:-}"; then
  restore_previous_state "$COMPOSE_PREV"
  exit 1
fi
if ! prepare_runtime_permissions "$ROOT" "$RUNTIME_UID" "$RUNTIME_GID"; then
  restore_previous_state "$COMPOSE_PREV"
  exit 1
fi
if ! preflight_runtime "$ROOT" "$RUNTIME_UID" "$RUNTIME_GID"; then
  restore_previous_state "$COMPOSE_PREV"
  exit 1
fi

"${WXA_COMPOSE[@]}" up -d --no-build
HEALTH_URL="$(resolve_health_url "$ENV_FILE")"

if ! verify_container_user "$RUNTIME_UID"; then
  show_runner_diagnostics
  rollback_runner "$PREV_IMAGE_ID" "$COMPOSE_PREV" "$HEALTH_URL" || true
  exit 1
fi

echo "等待健康检查（$HEALTH_URL）…"
if wait_for_health "$HEALTH_URL" 60; then
  echo "wechat-ci-runner 健康检查通过。"
  exit 0
fi

show_runner_diagnostics
rollback_runner "$PREV_IMAGE_ID" "$COMPOSE_PREV" "$HEALTH_URL" || true
exit 1
