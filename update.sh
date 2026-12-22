#!/usr/bin/env bash
# =============================================================================
# RouterPlus++ 升级 / 回滚（neo 线）
#
# 用法（在**新**发布包目录里执行）：
#   sudo ./update.sh                       # 升级到本包版本
#   sudo ./update.sh --force               # 允许同版本重装 / 降级
#   sudo ./update.sh --rollback            # 回到上一次升级前的版本
#   sudo ./update.sh --prefix /srv/rp --no-systemd
#
# 语义：
#   * 升级前把 rp / dist / version.json 备份到 <prefix>/.prev（回滚点）；
#   * 起不来自动回滚，并保留失败版本到 <prefix>/.failed 供排查；
#   * versionCode 只许变大（C9.4：破坏性变更只在 minor 边界，降级需 --force）；
#   * 每次动作写 <prefix>/history.log。
# =============================================================================
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${PREFIX:-}"
USE_SYSTEMD=1
ROLLBACK=0
FORCE=0
SERVICE="routerplus"

log()  { echo "[update] $*"; }
ok()   { echo "  ✓ $*"; }
warn() { echo "  ! $*" >&2; }
die()  { echo "✗ 错误：$*" >&2; exit 1; }
step() { echo "▶ $*"; }

usage() { sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --rollback) ROLLBACK=1; shift ;;
    --force) FORCE=1; shift ;;
    --no-systemd) USE_SYSTEMD=0; shift ;;
    -h|--help) usage 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

# ── 0. 找安装位置 ───────────────────────────────────────────
if [ -z "$PREFIX" ]; then
  if [ -f /opt/routerplus/version.json ]; then
    PREFIX=/opt/routerplus
  else
    die "找不到已安装的 RouterPlus（/opt/routerplus 不存在）；用 --prefix 指定，首次安装请跑 ./deploy.sh"
  fi
fi
[ -f "$PREFIX/version.json" ] || die "$PREFIX 里没有 version.json，不像是部署目录"
[ -f "$PREFIX/rp.toml" ] || die "$PREFIX 里没有 rp.toml"

if [ "$USE_SYSTEMD" -eq 1 ]; then
  [ "$(id -u)" -eq 0 ] || die "systemd 模式需要 root；非 root 请加 --no-systemd"
  command -v systemctl >/dev/null || die "没有 systemctl；请加 --no-systemd"
fi
command -v curl >/dev/null || die "缺 curl（健康检查要用）"

json_field() {
  local key="$1" file="$2"
  sed -n "s/.*\"$key\": *\"\\([^\"]*\\)\".*/\\1/p" "$file" | head -1
}
json_code() { sed -n 's/.*"versionCode": *\([0-9]*\).*/\1/p' "$1" | head -1; }

ADMIN_PORT="$(sed -n 's/^admin_listen *= *"[^:]*:\([0-9]*\)".*/\1/p' "$PREFIX/rp.toml" | head -1)"
ADMIN_PORT="${ADMIN_PORT:-8081}"
HEALTH_URL="http://127.0.0.1:$ADMIN_PORT/health"

log "安装目录 $PREFIX（管理面健康检查 $HEALTH_URL）"

# ── 1. 服务控制 ─────────────────────────────────────────────
stop_service() {
  if [ "$USE_SYSTEMD" -eq 1 ] && systemctl list-unit-files "$SERVICE.service" >/dev/null 2>&1 \
     && [ -f "/etc/systemd/system/$SERVICE.service" ]; then
    systemctl stop "$SERVICE" || true
  elif [ -f "$PREFIX/run/rp.pid" ]; then
    local pid; pid="$(cat "$PREFIX/run/rp.pid")"
    # pid 可能被系统回收给别的进程：先确认它真的是我们的 rp
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && ! ps -p "$pid" -o cmd= | grep -q "rp serve"; then
      warn "pid $pid 已经不是 rp 进程，忽略 pid 文件"
      rm -f "$PREFIX/run/rp.pid"
      return 0
    fi
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" || true
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
    fi
    rm -f "$PREFIX/run/rp.pid"
  fi
}

start_service() {
  if [ "$USE_SYSTEMD" -eq 1 ] && [ -f "/etc/systemd/system/$SERVICE.service" ]; then
    systemctl start "$SERVICE"
  else
    # 不用 setsid：它会再 fork，$! 就不是 rp 的 pid；
    # 也不能写成 `( cd x && cmd & )`——那样 $! 是子 shell 的 pid。
    pushd "$PREFIX" >/dev/null
    nohup "$PREFIX/bin/rp" serve --config "$PREFIX/rp.toml" \
      >> "$PREFIX/logs/rp.log" 2>&1 < /dev/null &
    echo $! > "$PREFIX/run/rp.pid"
    popd >/dev/null
  fi
}

health_body() { curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null || true; }

# 健康检查必须核对版本：老进程还占着端口时，200 也会骗人
wait_healthy_for() {
  local want="$1"
  for _ in $(seq 1 40); do
    case "$(health_body)" in
      *"\"version\":\"$want\""*) return 0 ;;
    esac
    sleep 0.5
  done
  return 1
}

# 停服务后确认端口真的没人应答，否则拒绝替换文件（避免「升级完还是旧进程」）
wait_stopped() {
  for _ in $(seq 1 20); do
    [ -z "$(health_body)" ] && return 0
    sleep 0.5
  done
  return 1
}

# ── 2. 回滚模式 ─────────────────────────────────────────────
restore_prev() {
  [ -f "$PREFIX/.prev/version.json" ] || return 1
  local want; want="$(json_field version "$PREFIX/.prev/version.json")"
  step "从 .prev 恢复（$want）"
  stop_service
  wait_stopped || warn "停服务超时，仍然尝试恢复"
  [ -f "$PREFIX/.prev/rp" ] && install -m 755 "$PREFIX/.prev/rp" "$PREFIX/bin/rp"
  if [ -d "$PREFIX/.prev/dist" ]; then
    rm -rf "$PREFIX/dist" && cp -a "$PREFIX/.prev/dist" "$PREFIX/dist"
  fi
  cp -a "$PREFIX/.prev/version.json" "$PREFIX/version.json"
  start_service
  wait_healthy_for "$want"
}

if [ "$ROLLBACK" -eq 1 ]; then
  [ -f "$PREFIX/.prev/version.json" ] || die "没有可回滚的版本（$PREFIX/.prev 不存在）"
  BEFORE="$(json_field version "$PREFIX/version.json")"
  if restore_prev; then
    AFTER="$(json_field version "$PREFIX/version.json")"
    printf '%s\trollback\t%s -> %s\t%s\n' "$(date -Is)" "$BEFORE" "$AFTER" "$(json_code "$PREFIX/version.json")" >> "$PREFIX/history.log"
    ok "已回滚到 $AFTER"
    exit 0
  fi
  warn "回滚后健康检查失败，看日志："
  [ "$USE_SYSTEMD" -eq 1 ] && journalctl -u "$SERVICE" -n 30 --no-pager || tail -n 30 "$PREFIX/logs/rp.log" || true
  die "回滚失败，需要人工介入"
fi

# ── 3. 升级：校验新包 ───────────────────────────────────────
step "检查新发布包"
for f in rp dist/index.html version.json; do
  [ -e "$PKG_DIR/$f" ] || die "发布包缺 $f（前端必须先构建成 dist/）"
done
if [ -f "$PKG_DIR/SHA256SUMS" ] && command -v sha256sum >/dev/null; then
  ( cd "$PKG_DIR" && sha256sum -c --quiet SHA256SUMS ) || die "校验和不匹配：发布包不完整或被改过"
  ok "校验和通过"
fi

NEW_VERSION="$(json_field version "$PKG_DIR/version.json")"
NEW_CODE="$(json_code "$PKG_DIR/version.json")"
OLD_VERSION="$(json_field version "$PREFIX/version.json")"
OLD_CODE="$(json_code "$PREFIX/version.json")"
[ -n "$NEW_VERSION" ] && [ -n "$NEW_CODE" ] || die "新包 version.json 解析失败"

BIN_VERSION="$("$PKG_DIR/rp" --version 2>/dev/null | awk '{print $NF}')"
[ "$BIN_VERSION" = "${NEW_VERSION#neo-}" ] || die "版本不一致：rp 自报 ${BIN_VERSION:-?}，version.json 是 $NEW_VERSION"

log "当前 $OLD_VERSION (code=$OLD_CODE) → 目标 $NEW_VERSION (code=$NEW_CODE)"
if [ "$NEW_CODE" -lt "$OLD_CODE" ] && [ "$FORCE" -ne 1 ]; then
  die "versionCode 从 $OLD_CODE 降到 $NEW_CODE：降级需要 --force（C9.4 破坏性变更只在 minor 边界）"
fi
if [ "$NEW_CODE" -eq "$OLD_CODE" ] && [ "$FORCE" -ne 1 ]; then
  warn "版本号相同（$NEW_VERSION）：重装同一版本请加 --force"
  exit 0
fi

# ── 4. 备份 → 替换 → 启动 ───────────────────────────────────
step "备份回滚点到 $PREFIX/.prev"
rm -rf "$PREFIX/.prev"
mkdir -p "$PREFIX/.prev"
install -m 755 "$PREFIX/bin/rp" "$PREFIX/.prev/rp"
cp -a "$PREFIX/version.json" "$PREFIX/.prev/version.json"
[ -d "$PREFIX/dist" ] && cp -a "$PREFIX/dist" "$PREFIX/.prev/dist"

step "停止服务并替换文件"
stop_service
wait_stopped || die "旧进程没有停下来（$HEALTH_URL 仍有响应）：拒绝覆盖文件，先排查 pid/端口占用"
install -m 755 "$PKG_DIR/rp" "$PREFIX/bin/rp"
rm -rf "$PREFIX/dist.new" && cp -a "$PKG_DIR/dist" "$PREFIX/dist.new"
rm -rf "$PREFIX/dist" && mv "$PREFIX/dist.new" "$PREFIX/dist"
cp -a "$PKG_DIR/version.json" "$PREFIX/version.json"
# 随包地理数据：覆盖升级即可（a14 及更早版本不读它，回滚不需要还原）
if [ -d "$PKG_DIR/geo" ]; then
  rm -rf "$PREFIX/bin/geo.new" && cp -a "$PKG_DIR/geo" "$PREFIX/bin/geo.new"
  rm -rf "$PREFIX/bin/geo" && mv "$PREFIX/bin/geo.new" "$PREFIX/bin/geo"
  ok "随包地理数据已更新（DB-IP Lite，CC BY 4.0）"
fi
start_service

if wait_healthy_for "$NEW_VERSION"; then
  printf '%s\tupdate\t%s -> %s\t%s\n' "$(date -Is)" "$OLD_VERSION" "$NEW_VERSION" "$NEW_CODE" >> "$PREFIX/history.log"
  echo
  echo "==================== 升级完成 ===================="
  echo "  $OLD_VERSION  →  $NEW_VERSION (versionCode=$NEW_CODE)"
  echo "  回滚命令：./update.sh --prefix $PREFIX --rollback"
  echo "================================================="
  exit 0
fi

# ── 5. 失败回滚 ─────────────────────────────────────────────
warn "新版本健康检查失败，自动回滚到 $OLD_VERSION"
if [ "$USE_SYSTEMD" -eq 1 ]; then journalctl -u "$SERVICE" -n 30 --no-pager || true; else tail -n 30 "$PREFIX/logs/rp.log" || true; fi
mkdir -p "$PREFIX/.failed"
cp -a "$PKG_DIR/version.json" "$PREFIX/.failed/version.json" 2>/dev/null || true
install -m 755 "$PKG_DIR/rp" "$PREFIX/.failed/rp" 2>/dev/null || true
if restore_prev; then
  printf '%s\tupdate-failed\t%s -> %s\t%s\n' "$(date -Is)" "$OLD_VERSION" "$NEW_VERSION" "$NEW_CODE" >> "$PREFIX/history.log"
  die "升级失败，已回滚到 $OLD_VERSION（失败产物在 $PREFIX/.failed）"
fi
die "升级失败且回滚也起不来，需要人工介入（日志：journalctl -u $SERVICE / $PREFIX/logs/rp.log）"