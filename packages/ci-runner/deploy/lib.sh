#!/usr/bin/env bash
# 腾讯云执行器部署公共函数，只被 tencent-install.sh / tencent-update.sh source。
# 职责：探测容器实际运行 UID/GID、校正宿主机持久化目录权限、启动前写权限预检、
# 健康检查失败诊断与回滚。
#
# 约束：不修改私钥、Token、白名单文件内容；不使用 chmod 777；不把容器改成 root。
# 目录 0700、私钥/白名单文件 0600，属主为镜像实际运行用户。

RUNNER_IMAGE="${CI_RUNNER_IMAGE:-wechat-ci-runner:0.1.0}"
RUNNER_CONTAINER="${CI_CONTAINER_NAME:-wechat-ci-runner}"
RUNNER_PLATFORM="${CI_PLATFORM:-linux/amd64}"

log() { printf '[ci-deploy] %s\n' "$*"; }
die() { printf '[ci-deploy] 错误：%s\n' "$*" >&2; exit 1; }

# 从 .env 读取键值，不执行文件内容，不输出 Token。
env_value() { # env_value ENV_FILE KEY
  [ -f "$1" ] || return 0
  awk -F= -v key="$2" '
    $0 !~ /^[[:space:]]*#/ {
      name = $1
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      if (name == key) { sub(/^[^=]*=/, ""); print; exit }
    }' "$1"
}

# 探测镜像实际运行用户：优先 CI_RUNTIME_USER，其次 compose 里的 user，最后镜像默认 USER。
# 结果写入 RUNTIME_UID / RUNTIME_GID。
detect_runtime_ids() { # detect_runtime_ids IMAGE [COMPOSE_USER]
  local image="$1" compose_user="${2:-}" ids user_args=()
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    printf '[ci-deploy] 错误：镜像不存在：%s；请先构建（docker compose build）\n' "$image" >&2
    return 1
  fi

  if [ -n "${CI_RUNTIME_USER:-}" ]; then
    compose_user="$CI_RUNTIME_USER"
  fi
  [ -n "$compose_user" ] && user_args=(--user "$compose_user")

  if ! ids="$(docker run --rm --platform "$RUNNER_PLATFORM" "${user_args[@]}" \
      --entrypoint sh "$image" -c 'id -u; id -g' 2>/dev/null)"; then
    printf '[ci-deploy] 错误：无法探测镜像运行时用户：%s；请确认镜像可以启动\n' "$image" >&2
    return 1
  fi
  RUNTIME_UID="$(printf '%s\n' "$ids" | sed -n '1p' | tr -d '[:space:]')"
  RUNTIME_GID="$(printf '%s\n' "$ids" | sed -n '2p' | tr -d '[:space:]')"
  if [[ ! "$RUNTIME_UID" =~ ^[0-9]+$ || ! "$RUNTIME_GID" =~ ^[0-9]+$ ]]; then
    printf '[ci-deploy] 错误：镜像返回的 UID/GID 不合法：uid=%s gid=%s\n' "${RUNTIME_UID:-?}" "${RUNTIME_GID:-?}" >&2
    return 1
  fi
  if [ "$RUNTIME_UID" = "0" ]; then
    printf '%s\n' '[ci-deploy] 错误：镜像以 root 运行（uid=0）。部署要求非 root；请检查 Dockerfile 的 USER，不要用 root 或 0777 规避权限问题' >&2
    return 1
  fi
  log "容器实际运行用户：uid=$RUNTIME_UID gid=$RUNTIME_GID（镜像 $image）"
}

# 读取 compose 解析后的 user 字段（支持 docker-compose.override）。
compose_user() { # compose_user COMPOSE_ROOT ENV_FILE COMPOSE_FILE
  local root="$1" env_file="$2" compose_file="$3" value
  value="$(docker compose --project-directory "$root" --env-file "$env_file" -f "$compose_file" config 2>/dev/null \
    | awk '$1 == "user:" { print $2; exit }' || true)"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  printf '%s' "$value"
}

# 校正宿主机持久化目录：属主改为运行用户，目录 0700，私钥/白名单文件 0600。
# 只改属主和权限位，不改任何文件内容。
prepare_runtime_permissions() { # prepare_runtime_permissions ROOT UID GID
  local root="$1" uid="$2" gid="$3" dir
  for dir in "$root/keys" "$root/tmp" "$root/config"; do
    mkdir -p "$dir"
    chown "$uid:$gid" "$dir"
    chmod 700 "$dir"
  done
  chown -R "$uid:$gid" "$root/keys" "$root/tmp"
  find "$root/keys" -type d -exec chmod 700 {} +
  find "$root/keys" -type f -name '*.key' -exec chmod 600 {} +

  # 白名单及 .bak 只修正属主/权限；内容保持原样。
  find "$root/config" -maxdepth 1 -type f -exec chown "$uid:$gid" {} +
  find "$root/config" -maxdepth 1 -type f -exec chmod 600 {} +

  # 清理以前失败启动留下的预检临时文件（不触碰 allowlist 及其备份）。
  find "$root/tmp" "$root/config" "$root/keys" -maxdepth 1 -name '.wxa-preflight-*' -type f -delete 2>/dev/null || true

  log "已校正持久化目录：$root/{keys,tmp,config} 属主 $uid:$gid，目录 0700、文件 0600"
}

# 启动前用与 compose 相同的只读根文件系统、tmpfs、挂载和运行用户做真实写探测。
# 新建再删除临时文件，不读写 allowlist/私钥内容。
preflight_runtime() { # preflight_runtime ROOT UID GID
  local root="$1" uid="$2" gid="$3" check_allowlist=0 output body
  [ -e "$root/config/allowlist.json" ] && check_allowlist=1

  body="$(cat <<'EOS'
set -u
uid="$(id -u)"
gid="$(id -g)"
[ "$uid" = "$EXPECT_UID" ] || { echo "运行用户不一致：期望 $EXPECT_UID，实际 $uid"; exit 10; }
[ "$uid" != 0 ] || { echo "容器不能以 root 运行"; exit 16; }
for dir in /app/tmp /app/config /app/keys; do
  probe="$dir/.wxa-preflight-$$"
  if ! ( set -C; : > "$probe" ) 2>/dev/null; then
    echo "目录不可写：$dir（uid=$uid）"
    exit 11
  fi
  rm -f "$probe" || { echo "临时文件无法删除：$dir"; exit 14; }
done
if [ "$CHECK_ALLOWLIST" = 1 ]; then
  [ -r /app/config/allowlist.json ] || { echo "allowlist.json 不可读：修正属主即可，不要改内容"; exit 12; }
  [ -w /app/config/allowlist.json ] || { echo "allowlist.json 不可写：修正属主即可，不要改内容"; exit 13; }
fi
cache="/app/tmp/.summer-preflight-$$"
mkdir "$cache" 2>/dev/null || { echo "Summer 编译缓存目录不可写：/app/tmp（uid=$uid）"; exit 15; }
rmdir "$cache"
echo "preflight ok uid=$uid"
EOS
)"

  if ! output="$(docker run --rm --platform "$RUNNER_PLATFORM" \
      --read-only --user "$uid:$gid" \
      --cap-drop ALL --security-opt no-new-privileges \
      --network none \
      --tmpfs /tmp:rw,noexec,nosuid,size=16m \
      -v "$root/tmp:/app/tmp" \
      -v "$root/config:/app/config" \
      -v "$root/keys:/app/keys" \
      -e EXPECT_UID="$uid" \
      -e CHECK_ALLOWLIST="$check_allowlist" \
      -e WXA_PREFLIGHT="$body" \
      --entrypoint sh "$RUNNER_IMAGE" -c 'printf "%s\n" "$WXA_PREFLIGHT" | sh' 2>&1)"; then
    printf '%s\n' "$output" | sed 's/^/[ci-deploy]   /' >&2
    printf '[ci-deploy] 错误：启动前写权限预检失败（uid=%s gid=%s）。请检查宿主机 %s/{keys,tmp,config} 的属主/权限；不要使用 chmod 777 或 root 运行\n' "$uid" "$gid" "$root" >&2
    return 1
  fi
  log "启动前写权限预检通过：tmp/config/keys 与 Summer 编译缓存目录均可写"
}

# 启动后核对容器实际用户与预检用户一致，避免 compose 覆盖导致预检结论失真。
verify_container_user() { # verify_container_user UID
  local expected="$1" actual
  actual="$(docker exec "$RUNNER_CONTAINER" id -u 2>/dev/null || true)"
  if [ -z "$actual" ]; then
    log "警告：容器尚未就绪，无法核对运行用户；继续等待健康检查"
    return 0
  fi
  if [ "$actual" != "$expected" ]; then
    printf '[ci-deploy] 错误：容器实际运行 uid=%s，与预检 uid=%s 不一致\n' "$actual" "$expected" >&2
    return 1
  fi
  log "容器实际运行用户核对通过：uid=$actual"
}

resolve_health_url() { # resolve_health_url ENV_FILE
  local env_file="$1" bind port
  if [ -n "${CI_HEALTH_URL:-}" ]; then
    printf '%s' "$CI_HEALTH_URL"
    return 0
  fi
  bind="$(env_value "$env_file" CI_BIND_IP)"; bind="${bind:-100.97.35.0}"
  port="$(env_value "$env_file" CI_PORT)"; port="${port:-8310}"
  printf 'http://%s:%s/health' "$bind" "$port"
}

wait_for_health() { # wait_for_health URL [TRIES]
  local url="$1" tries="${2:-60}" i
  for i in $(seq 1 "$tries"); do
    if curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

capture_previous_state() {
  PREV_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$RUNNER_CONTAINER" 2>/dev/null || true)"
  if [ -z "$PREV_IMAGE_ID" ]; then
    PREV_IMAGE_ID="$(docker image inspect -f '{{.Id}}' "$RUNNER_IMAGE" 2>/dev/null || true)"
  fi
  if [ -n "$PREV_IMAGE_ID" ]; then
    log "已记录上一版本镜像：$PREV_IMAGE_ID"
  else
    log "没有可回滚的历史镜像（首次部署）"
  fi
}

# 预检失败、尚未替换容器时：把镜像标签和 compose 恢复为上一版本，
# 旧容器继续运行，避免宿主机重启后误用未通过预检的镜像。
restore_previous_state() { # restore_previous_state PREV_COMPOSE
  local prev_compose="${1:-}"
  if [ -n "${PREV_IMAGE_ID:-}" ] && docker image inspect "$PREV_IMAGE_ID" >/dev/null 2>&1; then
    docker tag "$PREV_IMAGE_ID" "$RUNNER_IMAGE" || true
    log "已把镜像标签 $RUNNER_IMAGE 恢复为上一版本（容器未重启）"
  fi
  if [ -n "$prev_compose" ] && [ -f "$prev_compose" ] && [ "$prev_compose" != "$COMPOSE" ]; then
    cp -p "$prev_compose" "$COMPOSE" || true
    log "已恢复上一版 docker-compose.yml"
  fi
}

show_runner_diagnostics() {
  log "==== 健康检查失败诊断 ===="
  "${WXA_COMPOSE[@]}" ps 2>&1 || true
  if docker inspect "$RUNNER_CONTAINER" >/dev/null 2>&1; then
    docker inspect -f \
      '状态：{{.State.Status}} 退出码：{{.State.ExitCode}} 重启次数：{{.RestartCount}} 运行用户：{{.Config.User}}' \
      "$RUNNER_CONTAINER" || true
    printf '%s\n' '--- 最近日志（已过滤 Token/Authorization）---'
    docker logs --tail=200 "$RUNNER_CONTAINER" 2>&1 \
      | grep -viE 'authorization|bearer|ci_runner_token' | tail -n 80 || true
    printf '%s\n' '--- 权限/白名单关键错误 ---'
    docker logs --tail=400 "$RUNNER_CONTAINER" 2>&1 \
      | grep -Ei 'EACCES|EPERM|EROFS|E_ALLOWLIST|allowlist|permission|权限|uid=|启动失败' \
      | grep -viE 'authorization|bearer|ci_runner_token' | tail -n 40 \
      || printf '%s\n' '（日志里没有匹配到权限类错误）'
  else
    printf '容器 %s 不存在。\n' "$RUNNER_CONTAINER"
  fi
  printf '%s\n' \
    '排查提示：' \
    '  - EACCES/EROFS 指向 /app/config 或 /app/tmp：宿主机目录属主与镜像运行用户不一致，重跑部署脚本即可自动校正；不要 chmod 777 或改用 root。' \
    '  - 预检已通过仍启动失败：检查 .env 的 CI_ALLOW_REAL / CI_ALLOWED_APPIDS / CI_ALLOWLIST_MODE，以及 allowlist.json 是否损坏。' \
    '  - 手动替换白名单前先备份；脚本只改属主/权限，不改文件内容。'
}

# 回滚到上一版本镜像（若存在），并确认健康检查。失败返回 1。
rollback_runner() { # rollback_runner PREV_IMAGE_ID PREV_COMPOSE HEALTH_URL
  local prev_image="$1" prev_compose="$2" health_url="$3"
  log "==== 自动回滚 ===="
  if [ -z "$prev_image" ] || ! docker image inspect "$prev_image" >/dev/null 2>&1; then
    log "没有可用的历史镜像，停止容器以避免持续重启；修复后重新执行部署脚本。"
    "${WXA_COMPOSE[@]}" stop >/dev/null 2>&1 || true
    return 1
  fi
  docker tag "$prev_image" "$RUNNER_IMAGE" || return 1
  if [ -n "$prev_compose" ] && [ -f "$prev_compose" ]; then
    cp -p "$prev_compose" "$COMPOSE"
    log "已恢复上一版 docker-compose.yml"
  fi
  "${WXA_COMPOSE[@]}" up -d --no-build --force-recreate || return 1
  if wait_for_health "$health_url" 30; then
    log "已回滚到上一版本镜像（$prev_image），健康检查通过。"
    return 0
  fi
  log "回滚后健康检查仍失败；上一版本镜像保留为 $prev_image，请人工排查。"
  return 1
}
