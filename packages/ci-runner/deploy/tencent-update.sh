#!/usr/bin/env bash
# 腾讯云一键更新。保留 .env、keys、tmp、config；重新拉取源码并重建执行器镜像。
# 不修改已有私钥、Token、白名单内容；权限只按镜像实际运行 UID/GID 校正属主和权限位。
set -euo pipefail

ROOT="${CI_ROOT:-/data/wechat-ci-runner}"
SOURCE="${CI_SOURCE_DIR:-$ROOT/source}"
ENV_FILE="$ROOT/.env"
COMPOSE="$ROOT/docker-compose.yml"
COMPOSE_PREV="$ROOT/docker-compose.yml.prev"
LIB="$ROOT/deploy-lib.sh"
BRANCH="${CI_BRANCH:-develop}"

[ "$(id -u)" = "0" ] || { echo "请用 root 执行"; exit 1; }
[ -f "$ENV_FILE" ] || { echo "缺少 $ENV_FILE，请先运行 tencent-install.sh"; exit 1; }
[ -d "$SOURCE/.git" ] || { echo "缺少源码目录 $SOURCE"; exit 1; }
command -v docker >/dev/null || { echo "缺少 docker"; exit 1; }
command -v curl >/dev/null || { echo "缺少 curl（健康检查需要）"; exit 1; }

# 已安装的旧 update.sh 可能还带硬编码 UID 权限逻辑：先从源码拉取并切换到新脚本执行。
SELF_SOURCE="$SOURCE/packages/ci-runner/deploy/tencent-update.sh"
if [ "${WXA_UPDATE_REEXEC:-0}" != "1" ] && [ -f "$SELF_SOURCE" ]; then
  git -C "$SOURCE" fetch origin "$BRANCH" >/dev/null 2>&1 || true
  git -C "$SOURCE" checkout "$BRANCH" >/dev/null 2>&1 || true
  git -C "$SOURCE" pull --ff-only >/dev/null 2>&1 || true
  if ! cmp -s "$SELF_SOURCE" "${BASH_SOURCE[0]}"; then
    echo "检测到更新脚本已升级，切换到源码里的新版本重新执行…"
    WXA_UPDATE_REEXEC=1 exec bash "$SELF_SOURCE" "$@"
  fi
fi

echo "更新源码：$SOURCE ($BRANCH)"
git -C "$SOURCE" fetch origin "$BRANCH"
git -C "$SOURCE" checkout "$BRANCH"
git -C "$SOURCE" pull --ff-only

# 保留旧 compose，健康检查失败时可回滚。
if [ -f "$COMPOSE" ]; then
  cp -p "$COMPOSE" "$COMPOSE_PREV"
fi
install -m 644 "$SOURCE/packages/ci-runner/deploy/docker-compose.yml" "$COMPOSE"
install -m 755 "$SOURCE/packages/ci-runner/deploy/tencent-update.sh" "$ROOT/update.sh.new"
mv -f "$ROOT/update.sh.new" "$ROOT/update.sh"
install -m 755 "$SOURCE/packages/ci-runner/deploy/lib.sh" "$LIB"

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
  echo "更新完成，健康检查通过。"
  exit 0
fi

show_runner_diagnostics
rollback_runner "$PREV_IMAGE_ID" "$COMPOSE_PREV" "$HEALTH_URL" || true
exit 1
