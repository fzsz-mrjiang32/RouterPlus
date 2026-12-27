#!/usr/bin/env bash
# =============================================================================
# RouterPlus++ 一体化部署工具（安装 / 升级 / 回滚 / 健康检查，自动判断）
#
# 交互用法（TUI 菜单，自动判断新装还是升级）：
#   sudo ./rpctl.sh                    # 菜单：安装|升级 / 回滚 / 状态 / 健康检查 / 卸载
#   sudo ./rpctl.sh install            # 直接安装或升级（不用菜单）
#   sudo ./rpctl.sh rollback           # 回到上一次升级前的版本
#   sudo ./rpctl.sh status             # 服务状态 + 健康检查
#   sudo ./rpctl.sh uninstall          # 停服务并移除（数据目录保留，加 --purge 删数据）
#
# 常用参数：
#   --prefix /srv/rp --port 80 --console /_console --tls 8443
#   --no-systemd                       # 不用 systemd（对二进制 setcap，仍以 rpplus 运行）
#   --force                            # 允许同版本重装 / 降级
#
# 安全模型（生产默认）：
#   * 专用 rpplus/rpplus 系统用户运行，shell 为 nologin（进程被 RCE 也拿不到可写入口）；
#   * systemd AmbientCapabilities：CAP_NET_ADMIN（内核封禁 nftables）+
#     CAP_NET_BIND_SERVICE（绑 80/443 等特权端口）；不用 root；
#   * NoNewPrivileges / ProtectSystem=strict / PrivateTmp / ReadWritePaths 仅限数据目录；
#   * 管理面独立端口**默认关闭**：管理面只通过对外端口的控制台前缀（如 /_console/）访问，
#     探活走 `<console>/health`。
#
# 发布包必须包含：rp rp-storm dist/ geo/ version.json rp.example.toml
# =============================================================================
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${PREFIX:-/opt/routerplus}"
SERVICE="routerplus"
RUN_USER="rpplus"
RUN_GROUP="rpplus"
PORT="${PORT:-8080}"
TLS_PORT="${TLS_PORT:-8443}"
CONSOLE="${CONSOLE:-/_console}"
USE_SYSTEMD=1
WITH_TLS=1
FORCE=0
PURGE=0
MODE=""

log()  { echo "[rpctl] $*"; }
ok()   { echo "  ✓ $*"; }
warn() { echo "  ! $*" >&2; }
die()  { echo "✗ 错误：$*" >&2; exit 1; }
step() { echo "▶ $*"; }

installed() { [ -x "$PREFIX/rp" ]; }

usage() { sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    install|update|rollback|status|health|uninstall) MODE="$1"; shift ;;
    --prefix)   PREFIX="$2"; shift 2 ;;
    --port)     PORT="$2"; shift 2 ;;
    --console)  CONSOLE="$2"; shift 2 ;;
    --tls-port) TLS_PORT="$2"; shift 2 ;;
    --no-tls)   WITH_TLS=0; shift ;;
    --no-systemd) USE_SYSTEMD=0; shift ;;
    --force)    FORCE=1; shift ;;
    --purge)    PURGE=1; shift ;;
    -h|--help)  usage 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

require_root() {
  [ "$(id -u)" = "0" ] || die "请用 root 运行（sudo ./rpctl.sh $MODE）"
}

check_pkg() {
  step "检查发布包"
  for f in rp dist/index.html version.json rp.example.toml; do
    [ -e "$PKG_DIR/$f" ] || die "发布包缺 $f（前端必须先构建成 dist/）"
  done
  command -v curl >/dev/null || die "缺 curl（健康检查要用）"
  if [ -f "$PKG_DIR/SHA256SUMS" ] && command -v sha256sum >/dev/null; then
    ( cd "$PKG_DIR" && sha256sum -c --quiet SHA256SUMS ) || die "校验和不匹配：发布包不完整或被改过"
  fi
  ok "发布包完整（$(cat "$PKG_DIR/version.json" | grep -o '"version": *"[^"]*"' | head -1)）"
}

pkg_code()   { grep -o '"versionCode": *[0-9]*' "$PKG_DIR/version.json" | grep -o '[0-9]*'; }
inst_code()  { grep -o '"versionCode": *[0-9]*' "$PREFIX/version.json" 2>/dev/null | grep -o '[0-9]*' || echo 0; }

ensure_user() {
  step "专用运行用户 $RUN_USER"
  if ! id -u "$RUN_USER" >/dev/null 2>&1; then
    groupadd --system "$RUN_GROUP"
    useradd  --system --gid "$RUN_GROUP" --home-dir "$PREFIX" \
             --shell /usr/sbin/nologin --comment "RouterPlus runtime" "$RUN_USER"
    ok "已创建 $RUN_USER/$RUN_GROUP（shell=nologin）"
  else
    ok "已存在"
  fi
}

write_rp_toml() {
  # 管理面独立端口一律不写：管理面只走控制台前缀（见 rp.example.toml 说明）
  cat > "$PREFIX/rp.toml" <<EOF
listen = "0.0.0.0:$PORT"
tls_listen = "$( [ "$WITH_TLS" = 1 ] && echo "0.0.0.0:$TLS_PORT" || echo "" )"
data_dir = "$PREFIX/data"
web_dir = "$PREFIX/dist"
console_path = "$CONSOLE"
admin_password = ""
traffic_sample_rate = 0.05
log_level = "info"
EOF
  chown "$RUN_USER:$RUN_GROUP" "$PREFIX/rp.toml"
}

write_systemd_unit() {
  step "写 systemd 单元（加固 + 特权能力）"
  cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=RouterPlus++ (edge proxy + console)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
WorkingDirectory=$PREFIX
ExecStart=$PREFIX/rp serve --config $PREFIX/rp.toml
Restart=on-failure
RestartSec=3

# 特权能力：绑低端口 + nftables 内核封禁；除此之外不要任何 root 权限
AmbientCapabilities=CAP_NET_BIND_SERVICE CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_BIND_SERVICE CAP_NET_ADMIN
NoNewPrivileges=yes

# RCE 缩伤：只读系统、私有 tmp、可写仅限数据目录
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
ReadWritePaths=$PREFIX/data
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  ok "/etc/systemd/system/$SERVICE.service"
}

setcap_binary() {
  # 非 systemd 场景：直接把能力烙在二进制上（同样不给 root）
  if command -v setcap >/dev/null; then
    setcap 'cap_net_bind_service=+ep cap_net_admin=+ep' "$PREFIX/rp" \
      || warn "setcap 失败：低于 1024 的端口与内核封禁将不可用（功能会自动降级）"
    ok "二进制已带 cap_net_bind_service + cap_net_admin"
  else
    warn "缺 setcap（libcap）：特权端口与内核封禁将降级"
  fi
}

health() {
  # 探活走控制台前缀（管理面独立端口默认关闭）
  local base="http://127.0.0.1:$PORT$CONSOLE"
  for _ in $(seq 1 50); do
    if curl -fsS "$base/health" >/dev/null 2>&1; then
      ok "健康检查通过：$base/health"
      return 0
    fi
    sleep 0.4
  done
  warn "健康检查未通过：$base/health"
  return 1
}

start_service() {
  if [ "$USE_SYSTEMD" = 1 ] && command -v systemctl >/dev/null; then
    systemctl enable --now "$SERVICE" >/dev/null 2>&1 || systemctl restart "$SERVICE"
  else
    setcap_binary
    pkill -f "$PREFIX/rp serve" 2>/dev/null || true
    sleep 0.5
    su -s /bin/sh "$RUN_USER" -c "nohup $PREFIX/rp serve --config $PREFIX/rp.toml >> $PREFIX/rp.log 2>&1 &"
  fi
}

stop_service() {
  if [ "$USE_SYSTEMD" = 1 ] && command -v systemctl >/dev/null && systemctl list-unit-files | grep -q "$SERVICE"; then
    systemctl stop "$SERVICE" || true
  else
    pkill -f "$PREFIX/rp serve" 2>/dev/null || true
  fi
}

install_or_update() {
  require_root
  check_pkg
  local IS_UPDATE=0
  installed && IS_UPDATE=1
  if [ "$IS_UPDATE" = 1 ]; then
    step "检测到已有安装（$PREFIX）→ 走升级流程"
    local NEW OLD
    NEW="$(pkg_code)"; OLD="$(inst_code)"
    if [ "$NEW" -lt "$OLD" ] && [ "$FORCE" != 1 ]; then
      die "versionCode 倒退（$OLD → $NEW）：降级请加 --force"
    fi
  else
    step "全新安装 → $PREFIX"
  fi

  ensure_user
  mkdir -p "$PREFIX/data" "$PREFIX/dist"
  [ "$WITH_TLS" = 1 ] || true

  # 升级前留回滚点
  if [ "$IS_UPDATE" = 1 ]; then
    step "备份回滚点 → $PREFIX/.prev"
    rm -rf "$PREFIX/.prev"
    mkdir -p "$PREFIX/.prev"
    cp -a "$PREFIX/rp" "$PREFIX/dist" "$PREFIX/version.json" "$PREFIX/.prev/" 2>/dev/null || true
  fi

  step "落盘二进制与前端产物"
  # 先临时放好再原子换：升级中断不会留下半套
  install -m 0755 "$PKG_DIR/rp" "$PREFIX/.rp.new"
  mv -f "$PREFIX/.rp.new" "$PREFIX/rp"
  rm -rf "$PREFIX/dist.old" && mv "$PREFIX/dist" "$PREFIX/dist.old" 2>/dev/null || true
  cp -a "$PKG_DIR/dist/." "$PREFIX/dist/"
  rm -rf "$PREFIX/dist.old"
  cp -f "$PKG_DIR/version.json" "$PREFIX/version.json"
  [ -d "$PKG_DIR/geo" ] && rm -rf "$PREFIX/geo" && cp -a "$PKG_DIR/geo" "$PREFIX/geo"

  write_rp_toml
  chown -R "$RUN_USER:$RUN_GROUP" "$PREFIX/data"

  if [ "$USE_SYSTEMD" = 1 ] && command -v systemctl >/dev/null; then
    write_systemd_unit
  fi

  step "启动并做健康检查（$CONSOLE/health）"
  start_service
  if health; then
    echo "$(date '+%F %T') $( [ "$IS_UPDATE" = 1 ] && echo update || echo install ) → $(pkg_code) 成功" >> "$PREFIX/history.log"
    print_summary
  else
    if [ "$IS_UPDATE" = 1 ] && [ -d "$PREFIX/.prev" ]; then
      warn "升级失败：自动回滚到上一版本"
      stop_service
      cp -a "$PREFIX/.prev/rp" "$PREFIX/rp"
      rm -rf "$PREFIX/dist" && cp -a "$PREFIX/.prev/dist" "$PREFIX/dist"
      cp -f "$PREFIX/.prev/version.json" "$PREFIX/version.json"
      start_service
      health && ok "已回滚到旧版本（保留失败版本于 .prev 供排查）"
      echo "$(date '+%F %T') update → $(pkg_code) 失败，已回滚" >> "$PREFIX/history.log"
      die "升级失败，详情见 $PREFIX/history.log 与服务日志"
    else
      die "启动失败：看 journalctl -u $SERVICE 或 $PREFIX/rp.log"
    fi
  fi
}

rollback() {
  require_root
  [ -d "$PREFIX/.prev" ] || die "没有回滚点（$PREFIX/.prev 不存在）"
  step "回滚到 .prev 版本"
  stop_service
  cp -a "$PREFIX/.prev/rp" "$PREFIX/rp"
  rm -rf "$PREFIX/dist" && cp -a "$PREFIX/.prev/dist" "$PREFIX/dist"
  cp -f "$PREFIX/.prev/version.json" "$PREFIX/version.json"
  start_service
  health
  echo "$(date '+%F %T') rollback → $(inst_code)" >> "$PREFIX/history.log"
  ok "回滚完成"
}

show_status() {
  if command -v systemctl >/dev/null && systemctl list-unit-files 2>/dev/null | grep -q "$SERVICE"; then
    systemctl --no-pager status "$SERVICE" | head -12 || true
  fi
  if [ -f "$PREFIX/version.json" ]; then
    log "已装版本：$(cat "$PREFIX/version.json" | tr -d ' \n')"
  fi
  if health; then :; else
    warn "服务当前不健康"
  fi
}

uninstall_all() {
  require_root
  step "卸载（数据默认保留在 $PREFIX/data）"
  stop_service
  [ "$USE_SYSTEMD" = 1 ] && systemctl disable "$SERVICE" >/dev/null 2>&1 || true
  rm -f "/etc/systemd/system/$SERVICE.service"
  systemctl daemon-reload || true
  if [ "$PURGE" = 1 ]; then
    rm -rf "$PREFIX"
    warn "已连数据一起删除（--purge）"
  else
    rm -rf "$PREFIX/rp" "$PREFIX/dist" "$PREFIX/geo" "$PREFIX/.prev"
    ok "数据已保留：$PREFIX/data（含 keyring.key，务必随库一起备份）"
  fi
  ok "卸载完成；用户 $RUN_USER 保留（不再需要可 userdel $RUN_USER）"
}

print_summary() {
  cat <<EOF

──────────────────────────────────────────────────
  RouterPlus++ 已上线
  数据面     : http://0.0.0.0:$PORT（TLS: $( [ "$WITH_TLS" = 1 ] && echo "$TLS_PORT" || echo "关" )）
  控制台     : http://<你的域名>:$PORT$CONSOLE/
  管理面端口 : 关闭（默认；管理面只走控制台前缀）
  首次口令   : $PREFIX/data/admin-password（或 rp.toml 里设置）
  运行身份   : $RUN_USER:$RUN_GROUP（systemd 加固 + CAP_NET_BIND_SERVICE/CAP_NET_ADMIN）
  回滚       : sudo ./rpctl.sh rollback
──────────────────────────────────────────────────
EOF
}

# ── TUI 菜单 ────────────────────────────────────────────────
menu() {
  if installed; then
    log "检测到已有安装：$PREFIX（versionCode $(inst_code)）→ 默认走升级"
  else
    log "未检测到安装 → 默认走全新安装"
  fi
  echo
  echo "  1) 安装 / 升级（自动判断，含回滚点）"
  echo "  2) 回滚到上一版本"
  echo "  3) 状态与健康检查"
  echo "  4) 卸载"
  echo "  q) 退出"
  echo
  read -rp "选择 [1]: " choice || choice="1"
  case "${choice:-1}" in
    1) install_or_update ;;
    2) rollback ;;
    3) show_status ;;
    4) uninstall_all ;;
    q) exit 0 ;;
    *) install_or_update ;;
  esac
}

case "$MODE" in
  install|update) install_or_update ;;
  rollback) rollback ;;
  status|health) show_status ;;
  uninstall) uninstall_all ;;
  "") menu ;;
esac
