#!/usr/bin/env bash
# =============================================================================
# rpvm — RouterPlus version manager（版本管理器）
#
# 一键安装（复制粘贴即可）：
#   curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/rpvm.sh | sudo sh -s -- install
#
# 之后（/usr/local/bin/rpvm 已就位）：
#   rpvm update          # 升级到最新 release（自动健康检查 + 失败自动回滚）
#   rpvm rollback        # 回滚到上一版本
#   rpvm status          # 运行状态 + 健康检查
#   rpvm uninstall       # 卸载（数据保留）
#   rpvm list            # 看有哪些版本
#
# 指定版本：rpvm install neo-2.0.0-a16
# =============================================================================
set -euo pipefail

REPO="fzsz-mrjiang32/RouterPlus"
PREFIX="${PREFIX:-/opt/routerplus}"
SERVICE="routerplus"
BASE_URL="https://raw.githubusercontent.com/$REPO/main/rpvm.sh"

log()  { echo "[rpvm] $*"; }
ok()   { echo "  ✓ $*"; }
die()  { echo "✗ $*" >&2; exit 1; }
step() { echo "▶ $*"; }

fetch() { curl -fsSL "$1" 2>/dev/null || wget -qO- "$1"; }
download() { curl -fsSL -o "$2" "$1" 2>/dev/null || wget -qO "$2" "$1"; }
root_or_die() { [ "$(id -u)" = 0 ] || die "请用 sudo：curl -fsSL $BASE_URL | sudo sh -s -- $*"; }

api_releases() { fetch "https://api.github.com/repos/$REPO/releases?per_page=20"; }
latest_tag() { api_releases | grep -m1 '"tag_name"' | sed 's/.*"tag_name": *"\([^"]*\)".*/\1/'; }
inst_version() { grep -o '"version": *"[^"]*"' "$PREFIX/version.json" 2>/dev/null | head -1 | sed 's/.*"\(neo-[^"]*\)".*/\1/' || true; }

read_toml_port() { grep -m1 '^listen' "$PREFIX/rp.toml" 2>/dev/null | grep -o '[0-9]*$' || echo 8080; }
read_toml_console() { grep -m1 '^console_path' "$PREFIX/rp.toml" 2>/dev/null | sed 's/.*= *"\(.*\)"/\1/' || echo "/_console"; }

service_running() {
  command -v systemctl >/dev/null && systemctl is-active --quiet "$SERVICE" 2>/dev/null
}
start_service() {
  if command -v systemctl >/dev/null && [ -f "/etc/systemd/system/$SERVICE.service" ]; then
    systemctl restart "$SERVICE"
  else
    pkill -f "$PREFIX/rp serve" 2>/dev/null || true; sleep 0.5
    su -s /bin/sh rpplus -c "nohup $PREFIX/rp serve --config $PREFIX/rp.toml >> $PREFIX/rp.log 2>&1 &"
  fi
}
stop_service() {
  if command -v systemctl >/dev/null; then systemctl stop "$SERVICE" 2>/dev/null || true; fi
  pkill -f "$PREFIX/rp serve" 2>/dev/null || true
}
health_wait() {
  local port console
  port=$(read_toml_port); console=$(read_toml_console)
  for _ in $(seq 1 50); do
    curl -fsS "http://127.0.0.1:$port${console}/health" >/dev/null 2>&1 && return 0
    sleep 0.4
  done
  return 1
}

install_version() {
  root_or_die "${1:-install}"
  local tag="${1:-$(latest_tag)}"
  [ -n "$tag" ] || die "拿不到版本列表（GitHub 不可达？）：rpvm install <tag> 可指定版本"

  local cur; cur="$(inst_version)"
  if [ -n "$cur" ] && [ "$cur" = "$tag" ] && [ "${2:-}" != "--force" ]; then
    ok "已经是 $tag；重装请 rpvm install $tag --force"
    return 0
  fi

  local tmp; tmp="$(mktemp -d)"
  step "下载 $tag"
  download "https://github.com/$REPO/releases/download/$tag/routerplus-$tag-linux-x86_64.tar.gz" "$tmp/pkg.tar.gz"
  tar -xzf "$tmp/pkg.tar.gz" -C "$tmp"
  local dir="$tmp/routerplus-$tag-linux-x86_64"
  [ -d "$dir" ] || die "包结构不对：$dir 不存在"

  step "安装 / 升级（rpctl 自动判断；升级失败会自动回滚）"
  (cd "$dir" && ./rpctl.sh install)
  mkdir -p "$PREFIX" && echo "$tag" > "$PREFIX/.rpvm-last"

  step "安装 rpvm 命令到 /usr/local/bin"
  if download "$BASE_URL" /usr/local/bin/rpvm && chmod +x /usr/local/bin/rpvm; then
    ok "以后直接运行：rpvm update"
  else
    warn "自装失败（不影响本次安装）"
  fi
  rm -rf "$tmp"

  local port console
  port=$(read_toml_port); console=$(read_toml_console)
  cat <<EOF

──────────────────────────────────────────────────
  RouterPlus++ ($tag) 已就绪
  控制台   : http://<你的服务器>:$port$console/
  首次口令 : $PREFIX/data/admin-password
  管理端口 : 关闭（管理面走控制台前缀）
  下次升级 : rpvm update
──────────────────────────────────────────────────
EOF
}

do_update() {
  root_or_die update
  local tag; tag="$(latest_tag)"
  local cur; cur="$(inst_version)"
  if [ "$cur" = "$tag" ]; then
    ok "已是最新：$tag"
  else
    log "升级：${cur:-未安装} → $tag"
    install_version "$tag"
  fi
}

do_rollback() {
  root_or_die rollback
  [ -d "$PREFIX/.prev" ] || die "没有回滚点"
  step "回滚到 $PREFIX/.prev"
  stop_service
  cp -a "$PREFIX/.prev/rp" "$PREFIX/rp"
  rm -rf "$PREFIX/dist" && cp -a "$PREFIX/.prev/dist" "$PREFIX/dist"
  cp -f "$PREFIX/.prev/version.json" "$PREFIX/version.json"
  start_service
  health_wait && ok "已回滚，健康检查通过"
}

do_status() {
  if service_running; then ok "服务运行中"; else echo "  · 服务未运行"; fi
  [ -f "$PREFIX/version.json" ] && echo "  · 已装版本：$(grep -o '"version": *"[^"]*"' "$PREFIX/version.json" | head -1)"
  if health_wait; then
    local port console
    port=$(read_toml_port); console=$(read_toml_console)
    ok "健康检查通过：http://127.0.0.1:$port$console/"
  else
    echo "  ! 健康检查未通过"
  fi
}

do_uninstall() {
  root_or_die uninstall
  step "卸载（数据保留在 $PREFIX/data；连数据删请 rm -rf $PREFIX）"
  stop_service
  systemctl disable "$SERVICE" >/dev/null 2>&1 || true
  rm -f "/etc/systemd/system/$SERVICE.service" /usr/local/bin/rpvm
  systemctl daemon-reload 2>/dev/null || true
  rm -rf "$PREFIX/rp" "$PREFIX/dist" "$PREFIX/geo" "$PREFIX/.prev"
  ok "完成；不再需要可 userdel rpplus"
}

do_list() {
  log "可用版本（最新在前）："
  api_releases | grep '"tag_name"' | sed 's/.*"tag_name": *"\([^"]*\)".*/  \1/' | head -10
  echo "  · 当前已装：$(inst_version || echo 未安装)"
}

case "${1:-help}" in
  install) shift || true; install_version "$@" ;;
  update)  do_update ;;
  rollback) do_rollback ;;
  status)  do_status ;;
  uninstall) do_uninstall ;;
  list|versions) do_list ;;
  *) sed -n '2,20p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || cat <<'USAGE'
用法：
  curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/rpvm.sh | sudo sh -s -- install
  rpvm update | rollback | status | uninstall | list
USAGE
  ;;
esac
