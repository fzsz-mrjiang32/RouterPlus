#!/usr/bin/env bash
# =============================================================================
# RouterPlus++ 首次部署（neo 线）
#
# 用法（在解压后的发布包目录里执行）：
#   sudo ./deploy.sh                          # 装到 /opt/routerplus，HTTP 8080，带 systemd
#   sudo ./deploy.sh --prefix /srv/rp --port 80
#   sudo ./deploy.sh --no-systemd             # 不用 systemd，用 pid 文件托管
#   ./deploy.sh --prefix ~/rp --no-systemd --no-tls   # 非 root 试运行
#
# 这个脚本只做「第一次装」；已经装过请用 ./update.sh（带备份与自动回滚）。
# 发布包必须包含：rp（预编译二进制）、dist/（预编译前端）、version.json。
# =============================================================================
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${PREFIX:-/opt/routerplus}"
PORT="${PORT:-8080}"
ADMIN_PORT="${ADMIN_PORT:-8081}"
TLS_PORT="${TLS_PORT:-8443}"
TLS_LINE=""
WITH_TLS=1
USE_SYSTEMD=1
FORCE=0
SERVICE="routerplus"

log()  { echo "[deploy] $*"; }
ok()   { echo "  ✓ $*"; }
warn() { echo "  ! $*" >&2; }
die()  { echo "✗ 错误：$*" >&2; exit 1; }
step() { echo "▶ $*"; }

usage() {
  sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)   PREFIX="$2"; shift 2 ;;
    --port)     PORT="$2"; shift 2 ;;
    --admin-port) ADMIN_PORT="$2"; shift 2 ;;
    --tls-port) TLS_PORT="$2"; shift 2 ;;
    --no-tls)   WITH_TLS=0; shift ;;
    --no-systemd) USE_SYSTEMD=0; shift ;;
    --force)    FORCE=1; shift ;;
    -h|--help)  usage 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

# ── 0. 前置检查 ─────────────────────────────────────────────
step "检查发布包"
for f in rp dist/index.html version.json rp.example.toml; do
  [ -e "$PKG_DIR/$f" ] || die "发布包缺 $f（前端必须先构建成 dist/）"
done
command -v curl >/dev/null || die "缺 curl（健康检查要用）"

if [ -f "$PKG_DIR/SHA256SUMS" ] && command -v sha256sum >/dev/null; then
  ( cd "$PKG_DIR" && sha256sum -c --quiet SHA256SUMS ) || die "校验和不匹配：发布包不完整或被改过"
  ok "校验和通过"
else
  warn "没有 SHA256SUMS 或 sha256sum，跳过完整性校验"
fi

json_str() { sed -n "s/.*\"$1\": *\"\\([^\"]*\\)\".*/\\1/p" "$PKG_DIR/version.json" | head -1; }
VERSION="$(json_str version)"
VCODE="$(sed -n 's/.*"versionCode": *\([0-9]*\).*/\1/p' "$PKG_DIR/version.json" | head -1)"
[ -n "$VERSION" ] && [ -n "$VCODE" ] || die "version.json 解析失败（需要 version / versionCode）"

# 版本统一校验：二进制自报的版本必须与 version.json 一致（去掉 neo- 前缀比较）
BIN_VERSION="$("$PKG_DIR/rp" --version 2>/dev/null | awk '{print $NF}')"
EXPECT_VERSION="${VERSION#neo-}"
[ "$BIN_VERSION" = "$EXPECT_VERSION" ] || die "版本不一致：rp 自报 ${BIN_VERSION:-?}，version.json 是 $VERSION（应统一为 neo-$BIN_VERSION）"
ok "版本 $VERSION（versionCode=$VCODE）"

if [ -f "$PREFIX/version.json" ] && [ "$FORCE" -ne 1 ]; then
  INSTALLED="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$PREFIX/version.json" | head -1)"
  die "$PREFIX 里已经有部署（${INSTALLED:-未知版本}）；升级请用 ./update.sh，重装加 --force"
fi

if [ "$USE_SYSTEMD" -eq 1 ]; then
  [ "$(id -u)" -eq 0 ] || die "systemd 模式需要 root；非 root 请加 --no-systemd"
  command -v systemctl >/dev/null || die "没有 systemctl；请加 --no-systemd"
fi

# ── 1. 目录与文件 ───────────────────────────────────────────
step "安装到 $PREFIX"
mkdir -p "$PREFIX/bin" "$PREFIX/data" "$PREFIX/logs" "$PREFIX/run"
install -m 755 "$PKG_DIR/rp" "$PREFIX/bin/rp"
rm -rf "$PREFIX/dist.new"
cp -a "$PKG_DIR/dist" "$PREFIX/dist.new"
rm -rf "$PREFIX/dist"
mv "$PREFIX/dist.new" "$PREFIX/dist"
cp -a "$PKG_DIR/rp.example.toml" "$PREFIX/rp.example.toml"

# 随包地理数据（DB-IP Lite，CC BY 4.0）：与二进制同级，rp 在配置留空时会自动找到它
GEO_INSTALLED=0
if [ -d "$PKG_DIR/geo" ]; then
  rm -rf "$PREFIX/bin/geo.new"
  cp -a "$PKG_DIR/geo" "$PREFIX/bin/geo.new"
  rm -rf "$PREFIX/bin/geo"
  mv "$PREFIX/bin/geo.new" "$PREFIX/bin/geo"
  GEO_INSTALLED=1
  ok "随包地理数据已就位：$PREFIX/bin/geo（DB-IP Lite，CC BY 4.0，见其中的 NOTICE.md）"
else
  warn "发布包没有 geo/：地理条件将全部按 unknown 处理（不影响其他功能）"
fi
ok "二进制与前端产物已就位（dist/ 为预编译产物）"

# ── 2. 配置（已存在就不覆盖）─────────────────────────────────
if [ -f "$PREFIX/rp.toml" ]; then
  ok "沿用已有配置 $PREFIX/rp.toml"
else
  step "生成配置 $PREFIX/rp.toml"
  if [ "$WITH_TLS" -eq 1 ]; then TLS_LINE="0.0.0.0:$TLS_PORT"; fi
  cat > "$PREFIX/rp.toml" <<EOF
# 由 deploy.sh 生成（$VERSION）。改完重启生效：systemctl restart $SERVICE
listen = "0.0.0.0:$PORT"
tls_listen = "$TLS_LINE"
admin_listen = "127.0.0.1:$ADMIN_PORT"

data_dir = "$PREFIX/data"
web_dir = "$PREFIX/dist"

admin_password = ""
traffic_sample_rate = 0.05
cache_max_entries = 256
cache_max_body_bytes = 524288
log_level = "info"
console_path = "/_console"

trusted_proxies = []
ban_allow_loopback = true
login_max_attempts = 5
login_window_secs = 300
login_lock_secs = 60
login_lock_max_secs = 1800

compression_enabled = true
compression_min_bytes = 1024
EOF
  if [ "$GEO_INSTALLED" -eq 1 ]; then
    cat >> "$PREFIX/rp.toml" <<EOF

# 随包 DB-IP Lite（CC BY 4.0）。置空或删掉 geo 目录 = 全部 unknown（放行）
geoip_db = "$PREFIX/bin/geo/dbip-country-lite.mmdb"
geoip_asn_db = "$PREFIX/bin/geo/dbip-asn-lite.mmdb"
EOF
  fi
  chmod 600 "$PREFIX/rp.toml"
  ok "已写入（含随机管理员口令：首次启动后看 $PREFIX/data/admin-password）"
fi

# ── 3. 托管方式 ─────────────────────────────────────────────
SERVICE_FILE="/etc/systemd/system/$SERVICE.service"
if [ "$USE_SYSTEMD" -eq 1 ]; then
  step "写 systemd 单元 $SERVICE_FILE"
  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=RouterPlus++ (neo) $VERSION
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$PREFIX
ExecStart=$PREFIX/bin/rp serve --config $PREFIX/rp.toml
Restart=always
RestartSec=2
LimitNOFILE=65535
KillSignal=SIGTERM
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1 || true
  systemctl restart "$SERVICE"
else
  step "用 pid 文件启动（无 systemd）"
  mkdir -p "$PREFIX/run"
  if [ -f "$PREFIX/run/rp.pid" ] && kill -0 "$(cat "$PREFIX/run/rp.pid")" 2>/dev/null; then
    die "已有进程在跑（pid $(cat "$PREFIX/run/rp.pid")），先停掉或用 update.sh"
  fi
  cd "$PREFIX"
  # 直接 nohup + $!（不要用 setsid：它会再 fork 一次，$! 就不是 rp 的 pid 了）
  nohup "$PREFIX/bin/rp" serve --config "$PREFIX/rp.toml" >> "$PREFIX/logs/rp.log" 2>&1 < /dev/null &
  echo $! > "$PREFIX/run/rp.pid"
fi

# ── 4. 健康检查 ─────────────────────────────────────────────
step "健康检查 http://127.0.0.1:$ADMIN_PORT/health（必须回报 $VERSION）"
healthy=0
for _ in $(seq 1 40); do
  body="$(curl -fsS --max-time 2 "http://127.0.0.1:$ADMIN_PORT/health" 2>/dev/null || true)"
  case "$body" in
    *"\"version\":\"$VERSION\""*) healthy=1; break ;;
  esac
  sleep 0.5
done
if [ "$healthy" -ne 1 ]; then
  warn "健康检查失败。日志："
  if [ "$USE_SYSTEMD" -eq 1 ]; then journalctl -u "$SERVICE" -n 30 --no-pager || true; else tail -n 30 "$PREFIX/logs/rp.log" || true; fi
  die "部署未完成（服务已安装但没起来）"
fi
ok "服务已就绪"

# ── 5. 版本记录 ─────────────────────────────────────────────
cp -a "$PKG_DIR/version.json" "$PREFIX/version.json"
printf '%s\tdeploy\t%s\t%s\n' "$(date -Is)" "$VERSION" "$VCODE" >> "$PREFIX/history.log"

ADMIN_PW_FILE="$PREFIX/data/admin-password"
echo
echo "==================== 部署完成 ===================="
echo "  版本      : $VERSION (versionCode=$VCODE)"
echo "  目录      : $PREFIX"
echo "  入口      : http://<本机>:$PORT${TLS_LINE:+   https://<本机>:$TLS_PORT}"
echo "  控制台    : http://<本机>:$PORT/_console"
echo "  本机管理  : http://127.0.0.1:$ADMIN_PORT（仅管理面）"
if [ -f "$ADMIN_PW_FILE" ]; then
  echo "  管理员口令: $ADMIN_PW_FILE（首次登录后请改掉）"
else
  echo "  管理员口令: 首次启动生成在 $ADMIN_PW_FILE"
fi
echo "  升级/回滚 : ./update.sh [--rollback]"
echo "================================================="