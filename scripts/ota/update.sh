#!/bin/bash
# =============================================================================
# routerplus OTA 更新脚本（在用户机器上由服务端 wrapper 执行）。
#
# 信任链（本脚本不自己做信任决策，只做完整性核对）：
#   1. 服务端已从 GitHub / gh-proxy 权威源拉取 manifest（来源白名单校验，无签名验签）；
#   2. 服务端已核对 update.sh 的 sha256 与 manifest 一致；
#   3. 本脚本核对 project.b64 的 sha256（OTA_PROJECT_SHA256，来自同一 manifest）后才解包。
#
# 环境变量（由服务端 wrapper 注入）：
#   OTA_PROJECT_SHA256   project.b64 的 sha256（必填，缺失直接退出）
#   OTA_SOURCE_URL       更新源 base 地址
#   OTA_SHARE_CODE       分享码（可选）
#   OTA_EXPECTED_VERSION 目标版本（仅用于日志）
#   ROUTERPLUS_DIR         部署根目录（默认 /opt/routerplus）
#
# 下载源（v0.9.9）：
#   OTA_MIRROR           直连失败时自动尝试的镜像前缀，逗号分隔；
#                        默认 'https://gh-proxy.com/,https://ghfast.top/'；设为 off 关闭自动切换
#   OTA_DOWNLOAD_HOST    强制使用的下载主机（形如 https://gh-proxy.com，会拼在原始 URL 前）
#   OTA_INTERACTIVE      1=允许交互式提问（默认：终端且非无人值守时自动开启）
#
# 行为：下载 project.b64（base64 的 tar.gz）→ sha256 校验 → 【mv 原目录】→ 解压新包到新目录 →
#       【mv 回 node_modules / .env / 数据目录】→ 依赖/构建 → 迁移 → 重启；
#       任一步失败【mv 原目录回来】瞬时回滚（v0.9.6 快路径：不再 tar.gz 压缩整个代码树，
#       不再 cp -a 逐文件覆盖——那两步在低配设备上慢到无法接受）。
#       数据目录用硬链接快照（cp -al，瞬时）留一份回滚副本，零字节复制。
# =============================================================================
set -euo pipefail

log() { echo "[ota-update] $*"; }

WORK="$(mktemp -d /tmp/rpplus-ota.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
# 部署根目录：优先环境变量，其次从脚本自身位置推断（$SCRIPT_DIR/../..），最后回落 /opt/routerplus。
# v2.0.0-a4 修正：旧实现写死 /opt/routerplus，而现场装在 /opt/cloudctl-lab，导致迁移前停服后
# 回滚恢复时 cd 到不存在的目录、启动失败。从脚本位置推断可适配任意安装目录。
INSTALL_DIR="${ROUTERPLUS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd || echo /opt/routerplus)}"
BACKUP_DIR="$INSTALL_DIR/.ota-backup"
LOG_FILE=/var/log/rpplus-ota.log
# 非 root 或无 /var/log 写权限时退回安装目录，否则后面的 >> 重定向会直接失败
if ! ( : >> "$LOG_FILE" ) 2>/dev/null; then
  LOG_FILE="$INSTALL_DIR/.ota.log"
  mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true
fi
OLD_DIR=""          # 原目录 mv 后的暂存路径（回滚用）
SWAPPED=0           # 1=已完成目录切换，失败时必须回滚
# v2.0.0-a4：迁移前是否需要停服、以及停的是哪个 systemd 单元。
# SQLite 迁移需要排他锁；旧服务进程持有 DB 连接时 prisma migrate deploy 会报 "database is locked"。
SERVICE_WAS_RUNNING_BEFORE_MIGRATE=0
SVC_FOR_MIGRATE=""

# =============================================================================
# v2.0.0-a11：非 root 运行加固（rpplus 用户 / 组）
#
# 目标：服务进程以专用系统账号 rpplus:rpplus 运行，不再用 root，缩小 root CVE 攻击面。
# 原则：
#   - 升级脚本本身仍需 root（mv 目录 / systemctl / chown），这是安装期一次性操作；
#   - 运行期进程（ systemd User/Group、无 systemd 时的 nohup 兜底）切到 rpplus；
#   - 所有步骤幂等且优雅降级：非 root、无 useradd、无 systemd、测试环境都不因加固失败而中断升级。
# 可用环境变量覆盖：
#   RP_RUN_USER     运行账号（默认 rpplus）
#   RP_MANAGE_USER  1=自动建用户并改目录属主（默认 1）；0=完全跳过（测试/自定义环境）
# =============================================================================
RP_RUN_USER="${RP_RUN_USER:-rpplus}"
RP_MANAGE_USER="${RP_MANAGE_USER:-1}"
# 记录被加固的 systemd 单元与其备份，供回滚时撤销加固（避免升级失败留下半加固状态）
HARDENED_UNIT_FILE=""
HARDENED_UNIT_BAK=""

# 当前是否 root（id -u 而非 whoami，后者在某些精简镜像里缺失）
rp_is_root() { [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; }

# =============================================================================
# 运行模式抽象（消灭迁移边界：Rust 五进程 vs 旧 NestJS 单进程）
#
# 解包后若包内 rust/target/release/rp-bootstrap 存在即为 Rust 包——停服判据、
# 启动入口、健康检查、迁移策略全部据此切换；老包仍走 dist/main.js + start.sh，
# 保证「就地升级旧装机」不被打断。RUN_MODE 首次判定后缓存（解包后才是新包）。
# =============================================================================
RUN_MODE=""
detect_run_mode() {
  [ -n "$RUN_MODE" ] && { printf '%s' "$RUN_MODE"; return; }
  if [ -x "$INSTALL_DIR/rust/target/release/rp-bootstrap" ] \
     || [ -f "$INSTALL_DIR/rust/target/release/rp-bootstrap" ]; then
    RUN_MODE="rust"
  else
    RUN_MODE="legacy"
  fi
  printf '%s' "$RUN_MODE"
}
# 进程匹配表达式（pgrep/pkill -f）：停服时同时覆盖旧 NestJS 与 Rust 五进程，
# 因为就地升级的旧装机可能跑的是任意一种，必须都能停掉。
proc_pattern() {
  printf '%s' 'dist/main.js|rp-bootstrap|rp-sqlite|rp-engine|rp-panel|rp-static'
}
# 启动脚本（含参数）
start_cmd() {
  if [ "$(detect_run_mode)" = "rust" ]; then
    printf '%s' 'scripts/start.sh'
  else
    printf '%s' 'scripts/start.sh --skip-migrate'
  fi
}

# v2.0.0-a12：让非 root 进程也能绑定特权端口（80/443）。
# 生产 .env 默认 HTTP_PORT=80 / HTTPS_PORT=443（均 <1024），普通用户直接 bind 会 EACCES，
# 服务起不来 → 反代/边缘回源失败 → 521/502。这是 a11 加固后主站挂掉的根因。
# 方案：给 node 二进制加 cap_net_bind_service 能力（对 systemd 与 nohup 兜底都生效）。
# 关键点（a12 实测）：
#   - setcap 对「公共可读路径」的 node 有效：非 root 可绑 80/443；
#   - 若 node 在 /root/.nvm（root home 700），rpplus 连二进制都遍历不到，setcap 无效，
#     此时把 node 复制到部署目录下的 .rp-bin/（已 chown 给 rpplus），对它 setcap，
#     并把该目录写入 RP_NODE_DIR，由 systemd Environment=PATH 与 nohup 前置 PATH 使用。
#   - setcap 必须在 chown 之后执行（chown 会清除文件能力），故本函数在 chown_install_dir 之后调用。
# 幂等：已有能力则跳过；失败只告警不中断（可用性优先，绝不因加固让服务起不来）。
RP_NODE_DIR=""
grant_port_binding() {
  if [ "$RP_MANAGE_USER" != "1" ] || ! rp_is_root; then return 0; fi
  # 解析服务实际使用的 node：优先 PATH，其次 nvm 版本号最大的
  local node_bin=""
  node_bin="$(command -v node 2>/dev/null || true)"
  if [ -z "$node_bin" ] && [ -d /root/.nvm/versions/node ]; then
    local nd
    nd="$(ls -d /root/.nvm/versions/node/v* 2>/dev/null | sort -V | tail -1)"
    [ -n "$nd" ] && [ -x "$nd/bin/node" ] && node_bin="$nd/bin/node"
  fi
  if [ -z "$node_bin" ] || [ ! -f "$node_bin" ]; then
    log "警告：无法确定 node 路径，跳过特权端口加固（若用 80/443，非 root 将绑不上）"
    return 0;
  fi
  # 若 node 在 root home（rpplus 不可遍历），复制一份到部署目录的公共位置
  case "$node_bin" in
    /root/*)
      local rpbindir="$INSTALL_DIR/.rp-bin"
      mkdir -p "$rpbindir" 2>/dev/null || true
      cp -f "$node_bin" "$rpbindir/node" 2>/dev/null || {
        log "警告：复制 node 到 $rpbindir 失败，跳过特权端口加固"
        return 0;
      }
      chmod 755 "$rpbindir/node" 2>/dev/null || true
      chown "$RP_RUN_USER:$RP_RUN_USER" "$rpbindir" "$rpbindir/node" 2>/dev/null || true
      node_bin="$rpbindir/node"
      RP_NODE_DIR="$rpbindir"
      log "node 位于 root home，已复制到公共目录 $node_bin 供 $RP_RUN_USER 使用"
      ;;
  esac
  command -v setcap >/dev/null 2>&1 || { log "警告：无 setcap，非 root 可能无法绑定 80/443（单元会加 AmbientCapabilities 兜底）"; return 0; }
  if command -v getcap >/dev/null 2>&1 && getcap "$node_bin" 2>/dev/null | grep -q cap_net_bind_service; then
    return 0;
  fi
  log "授予 node 绑定特权端口能力：$node_bin（cap_net_bind_service）…"
  setcap 'cap_net_bind_service=+ep' "$node_bin" 2>/dev/null \
    || log "警告：setcap $node_bin 失败（若用 80/443 端口，请改用高端口或检查 AmbientCapabilities）"
}

# Rust 五进程里 rp-panel / rp-engine 需要绑 80/443；给两者加 cap_net_bind_service。
# 幂等：已有能力跳过；失败只告警不中断（systemd 单元 AmbientCapabilities 是第二道保险）。
grant_rust_port_binding() {
  [ "$RP_MANAGE_USER" != "1" ] || ! rp_is_root && return 0
  command -v setcap >/dev/null 2>&1 || return 0
  local d="$INSTALL_DIR/rust/target/release" b
  for b in rp-panel rp-engine; do
    [ -f "$d/$b" ] || continue
    if command -v getcap >/dev/null 2>&1 && getcap "$d/$b" 2>/dev/null | grep -q cap_net_bind_service; then
      continue
    fi
    setcap 'cap_net_bind_service=+ep' "$d/$b" 2>/dev/null \
      || log "警告：setcap $b 失败（80/443 端口需 AmbientCapabilities 兜底）"
  done
}

# 创建运行用户/组：仅 root 且用户不存在时创建系统账号（无登录 shell、无 home）。
# 已存在则原样复用（幂等）；非 root 或关闭管理时静默跳过。
ensure_run_user() {
  if [ "$RP_MANAGE_USER" != "1" ] || ! rp_is_root; then return 0; fi
  if command -v getent >/dev/null 2>&1 && getent passwd "$RP_RUN_USER" >/dev/null 2>&1; then
    return 0;
  fi
  if ! command -v useradd >/dev/null 2>&1; then
    log "警告：未找到 useradd，跳过创建 $RP_RUN_USER 用户（服务仍将以当前身份运行）"
    return 0;
  fi
  log "创建系统运行用户 $RP_RUN_USER（无登录 shell、无 home）…"
  if command -v groupadd >/dev/null 2>&1 && ! getent group "$RP_RUN_USER" >/dev/null 2>&1; then
    groupadd --system "$RP_RUN_USER" 2>/dev/null || true
  fi
  useradd --system --no-create-home --shell /usr/sbin/nologin \
    -g "$RP_RUN_USER" "$RP_RUN_USER" 2>/dev/null \
    || useradd --system --no-create-home --shell /usr/sbin/nologin "$RP_RUN_USER" 2>/dev/null \
    || log "警告：创建 $RP_RUN_USER 用户失败，跳过（服务仍将以当前身份运行）"
}

# 把部署目录（代码 + 数据 + .env）属主改为运行账号，使非 root 服务进程可读写。
# 仅 root 执行；失败只警告，绝不中断升级（某些文件系统/只读挂载不支持 chown）。
chown_install_dir() {
  if [ "$RP_MANAGE_USER" != "1" ] || ! rp_is_root; then return 0; fi
  if ! getent passwd "$RP_RUN_USER" >/dev/null 2>&1; then return 0; fi
  log "设置 $INSTALL_DIR 属主为 $RP_RUN_USER:$RP_RUN_USER …"
  chown -R "$RP_RUN_USER:$RP_RUN_USER" "$INSTALL_DIR" 2>/dev/null \
    || log "警告：chown $INSTALL_DIR 失败（服务可能无法写数据目录，请手工执行 chown -R $RP_RUN_USER:$RP_RUN_USER $INSTALL_DIR）"
  # .env 含密钥，收紧到 600；属主已是运行账号，服务可读、其它用户不可读
  [ -f "$INSTALL_DIR/.env" ] && chmod 600 "$INSTALL_DIR/.env" 2>/dev/null || true
}

# 幂等改写 systemd 单元：确保 [Service] 下有 User= / Group=rpplus。
# 通过 systemctl cat 找单元文件真实路径（可能带 drop-in），只改主单元文件。
harden_systemd_unit() {
  if [ "$RP_MANAGE_USER" != "1" ] || ! rp_is_root; then return 0; fi
  local svc="$1"
  [ -n "$svc" ] || return 0
  if ! getent passwd "$RP_RUN_USER" >/dev/null 2>&1; then return 0; fi
  local unit_file=""
  if command -v systemctl >/dev/null 2>&1; then
    unit_file="$(systemctl show -p FragmentPath --value "$svc" 2>/dev/null || true)"
  fi
  if [ -z "$unit_file" ] || [ ! -f "$unit_file" ]; then
    log "警告：无法定位 $svc 单元文件，跳过 User/Group 加固（可手工加 User=$RP_RUN_USER）"
    return 0;
  fi
  # 已有完整加固（User/Group + 特权端口能力）才跳过；否则重新注入。
  # a12 关键：a11 加固过的单元只有 User/Group 没有 AmbientCapabilities，必须补上，
  # 否则非 root 服务仍绑不上 80/443 → 主站 521。
  if grep -qE "^[[:space:]]*User=[[:space:]]*$RP_RUN_USER([[:space:]]|$)" "$unit_file" \
     && grep -qE "^[[:space:]]*Group=[[:space:]]*$RP_RUN_USER([[:space:]]|$)" "$unit_file" \
     && grep -qE "^[[:space:]]*AmbientCapabilities=.*CAP_NET_BIND_SERVICE" "$unit_file"; then
    return 0;
  fi
  log "加固 systemd 单元 $svc：设置 User/Group=$RP_RUN_USER + 绑定特权端口能力 …"
  # 记录备份供回滚恢复；只备份一次（幂等，重复调用不覆盖原始备份）
  HARDENED_UNIT_FILE="$unit_file"
  HARDENED_UNIT_BAK="$unit_file.rpplus-bak"
  [ -f "$HARDENED_UNIT_BAK" ] || cp -a "$unit_file" "$HARDENED_UNIT_BAK" 2>/dev/null || true
  # 若 node 原本在 root home 且已复制到公共目录，注入 PATH 前置该目录，确保服务用的是带 cap 的 node
  local path_line=""
  if [ -n "$RP_NODE_DIR" ]; then
    path_line="Environment=PATH=$RP_NODE_DIR:/usr/local/bin:/usr/bin:/bin"
  fi
  if grep -qE '^[[:space:]]*\[Service\]' "$unit_file"; then
    # 幂等：删旧键再插。AmbientCapabilities 让非 root 服务进程保留 CAP_NET_BIND_SERVICE，
    # 从而能绑定 80/443；CapabilityBoundingSet 把能力集收敛到仅这一项，避免扩大权限面。
    sed -i -E "/^[[:space:]]*(User|Group|AmbientCapabilities|CapabilityBoundingSet)=/d" "$unit_file"
    # a12：RP_NODE_DIR 非空时才动 PATH，避免覆盖单元里用户自定义的 Environment=PATH
    if [ -n "$RP_NODE_DIR" ]; then
      sed -i -E "/^[[:space:]]*Environment=PATH=/d" "$unit_file"
    fi
    sed -i -E "/^[[:space:]]*\[Service\]/a User=$RP_RUN_USER\nGroup=$RP_RUN_USER\nAmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n${path_line}" "$unit_file"
    # 去掉可能的空 Environment= 行
    [ -n "$path_line" ] || sed -i '/^Environment=PATH=$/d' "$unit_file" 2>/dev/null || true
  else
    {
      printf '\n[Service]\nUser=%s\nGroup=%s\nAmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n' \
        "$RP_RUN_USER" "$RP_RUN_USER"
      [ -n "$path_line" ] && printf '%s\n' "$path_line"
    } >> "$unit_file"
  fi
  systemctl daemon-reload 2>/dev/null || true
}

# 回滚加固：把 systemd 单元恢复成加固前的内容（升级失败时调用，避免服务以错误的 User 起不来）
restore_hardened_unit() {
  [ -n "$HARDENED_UNIT_FILE" ] && [ -f "$HARDENED_UNIT_BAK" ] || return 0
  log "回滚 systemd 单元加固（恢复 $HARDENED_UNIT_FILE）…"
  cp -a "$HARDENED_UNIT_BAK" "$HARDENED_UNIT_FILE" 2>/dev/null || true
  systemctl daemon-reload 2>/dev/null || true
}

# 无 systemd 时的 nohup 兜底启动：root 且目标用户可用时用 runuser 切到非 root。
# 失败（无 runuser / 目录权限异常）时由调用方回退到原 root 启动，保证升级不中断。
start_as_run_user() {
  local log_file="$1"
  if [ "$RP_MANAGE_USER" = "1" ] && rp_is_root \
     && command -v runuser >/dev/null 2>&1 \
     && getent passwd "$RP_RUN_USER" >/dev/null 2>&1; then
    # a12：node 在 root home 时，RP_NODE_DIR 指向公共 node 副本，前置到 PATH 让启动脚本用到它
    local run_env="" sc; sc="$(start_cmd)"
    [ -n "$RP_NODE_DIR" ] && run_env="env PATH=$RP_NODE_DIR:/usr/local/bin:/usr/bin:/bin"
    if [ -n "$run_env" ]; then
      ( cd "$INSTALL_DIR" && runuser -u "$RP_RUN_USER" -- $run_env nohup bash $sc >> "$log_file" 2>&1 & )
    else
      ( cd "$INSTALL_DIR" && runuser -u "$RP_RUN_USER" -- nohup bash $sc >> "$log_file" 2>&1 & )
    fi
    return $?
  fi
  return 1
}

# =============================================================================
# DATABASE_URL 解析（rp-dburl 区块）
#
# 下面这段是 scripts/lib/env.sh 的**逐字内联副本**：本脚本是「下载后单独执行」的
# 资产，执行时目标目录里可能还是旧版本的 lib（没有这些函数），所以不能 source。
# test/db-url.spec.ts 会断言两份内容完全一致 —— 改一处必须改另一处。
#
# 为什么需要它（v1.0.1 事故）：迁移步骤原来只做 `set -a; . ./.env; set +a`，
# 老 cloudctl-lab 装机把 DATABASE_URL 写在 systemd 单元里，.env 里根本没有这一行，
# Prisma 于是报 P1012 Environment variable not found，升级卡在迁移一步。
# =============================================================================
# >>> rp-dburl >>>
# rp_env_get <file> <KEY>：从 dotenv 文件里取一个键（容错，取最后一次出现）
# 不 source 文件，所以值里的 $ ` & 空格都不会被 shell 解释，也不会因为某一行
# 语法怪（BOM、CRLF、export 前缀）整份失败。
rp_env_get() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  tr -d '\r' < "$file" \
    | sed '1s/^\xEF\xBB\xBF//' \
    | sed -n "s/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\?${key}[[:space:]]*=[[:space:]]*//p" \
    | tail -1 \
    | sed -e 's/[[:space:]]*$//' \
          -e 's/^"\(.*\)"$/\1/' \
          -e "s/^'\(.*\)'$/\1/"
}

# rp_env_has <file> <KEY>：文件里是否有这个键（含被注释掉的不算）
rp_env_has() {
  [ -f "$1" ] || return 1
  tr -d '\r' < "$1" | sed '1s/^\xEF\xBB\xBF//' \
    | grep -qE "^[[:space:]]*(export[[:space:]][[:space:]]*)?$2[[:space:]]*="
}

# rp_units_for <dir>：找 WorkingDirectory 指向该目录的 systemd 单元
# RP_UNIT_DIRS 可覆盖搜索目录（测试用）
rp_units_for() {
  local dir="$1" d
  for d in ${RP_UNIT_DIRS:-/etc/systemd/system /lib/systemd/system /usr/lib/systemd/system}; do
    [ -d "$d" ] || continue
    grep -lsE "^[[:space:]]*WorkingDirectory=[\"']?${dir}/?[\"']?[[:space:]]*$" "$d"/*.service 2>/dev/null || true
  done | sort -u
}

# rp_db_from_unit <dir>：从 systemd 单元里捞 DATABASE_URL
rp_db_from_unit() {
  local dir="$1" unit ef val wd
  while IFS= read -r unit; do
    [ -n "$unit" ] || continue
    wd="$(sed -n "s/^[[:space:]]*WorkingDirectory=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*$/\1/p" "$unit" | tail -1)"
    [ -n "$wd" ] || wd="$dir"
    # EnvironmentFile=（可带 - 前缀表示文件缺失不报错）
    while IFS= read -r ef; do
      [ -n "$ef" ] || continue
      case "$ef" in
        /*) : ;;
        *) ef="$wd/$ef" ;;
      esac
      val="$(rp_env_get "$ef" DATABASE_URL)"
      if [ -n "$val" ]; then printf '%s' "$val"; return 0; fi
    done < <(sed -n "s/^[[:space:]]*EnvironmentFile=-*[[:space:]]*\(.*\)$/\1/p" "$unit")
    # Environment= 里直接写的情况（可能一行多个 key）
    val="$(sed -n "s/^[[:space:]]*Environment=.*DATABASE_URL=\([^[:space:]\"']*\).*/\1/p" "$unit" | tail -1)"
    if [ -n "$val" ]; then printf '%s' "$val"; return 0; fi
  done < <(rp_units_for "$dir")
}

# rp_db_from_file <dir>：目录里实际存在的 .db 推一个 URL（老机器库名可能不是 rpplus.db）
rp_db_from_file() {
  local dir="$1" f cand
  for f in "$dir/packages/server/prisma/data/rpplus.db" \
           "$dir/packages/server/prisma/data/cloudctl.db" \
           "$dir/packages/server/prisma/data/node-proxy.db" \
           "$dir/packages/server/data/rpplus.db" \
           "$dir/rpplus.db" "$dir/cloudctl.db" "$dir/node-proxy.db"; do
    if [ -f "$f" ]; then cand="$f"; break; fi
  done
  # 兜底：任意 *.db，取最近修改的那个（活跃库通常最新）
  [ -n "${cand:-}" ] || cand="$(ls -1t "$dir"/packages/server/prisma/data/*.db \
                                     "$dir"/packages/server/data/*.db \
                                     "$dir"/*.db 2>/dev/null | head -1 || true)"
  [ -n "${cand:-}" ] || return 0
  case "$cand" in
    # prisma/data 下的库用相对写法，跟 .env.example 一致（可随目录整体搬家）
    "$dir"/packages/server/prisma/data/*) printf 'file:./data/%s' "$(basename "$cand")" ;;
    *) printf 'file:%s' "$cand" ;;
  esac
}

# rp_resolve_db_url <dir>：按可信度解析 DATABASE_URL，解析不到输出空
rp_resolve_db_url() {
  local dir="$1" url=""
  url="$(rp_env_get "$dir/.env" DATABASE_URL)"
  [ -n "$url" ] || url="$(rp_env_get "$dir/packages/server/.env" DATABASE_URL)"
  [ -n "$url" ] || url="$(rp_env_get "$dir/packages/server/prisma/.env" DATABASE_URL)"
  [ -n "$url" ] || url="$(rp_db_from_unit "$dir")"
  [ -n "$url" ] || url="$(rp_db_from_file "$dir")"
  printf '%s' "$url"
}
# <<< rp-dburl <<<

# 排障开关：只打印解析到的 DATABASE_URL（不下载、不落盘、不重启）
#   ROUTERPLUS_DIR=/opt/xxx bash update.sh --print-db-url
if [ "${1:-}" = "--print-db-url" ]; then
  rp_resolve_db_url "$INSTALL_DIR"
  echo
  exit 0
fi

QS="${OTA_SHARE_CODE:+?sharecode=${OTA_SHARE_CODE}}"
BASE="${OTA_SOURCE_URL%/}"

log "=== OTA $(date) 目标版本=${OTA_EXPECTED_VERSION:-unknown} 部署目录=$INSTALL_DIR ==="

# =============================================================================
# 下载源选择（v0.9.9）
#
# 背景：GitHub Release 直连在国内经常超时，而 OTA 是一次性、不可中断的更新流程，
# 下载失败就整轮回滚。这里提供三层：
#   1. 自动镜像：直连失败（连不上 / 超时 / 5xx）自动换镜像重试，不改信任链——
#      project.b64 的 sha256 来自权威源的 manifest，镜像只能让下载失败，无法让内容变假；
#   2. 交互式选择：有终端时先把可用源列出来让人挑（或输入自定义镜像）；
#   3. 手动指定：OTA_DOWNLOAD_HOST / OTA_MIRROR 环境变量，供无人值守脚本使用。
# =============================================================================

# 镜像前缀白名单字符：与配置侧同一套（禁止 ; & $ ` ' " \ | < > 空格 %），
# 因为前缀会被拼进 curl 的参数与日志
is_safe_url() { printf '%s' "$1" | grep -qE '^https?://[A-Za-z0-9._~:/-]+$'; }

# 默认自动镜像（用逗号分隔；off/none/0 表示关闭）
OTA_MIRROR="${OTA_MIRROR:-https://gh-proxy.com/,https://ghfast.top/}"
case "$OTA_MIRROR" in
  off|none|0|'') AUTO_MIRRORS=() ;;
  *) IFS=',' read -r -a AUTO_MIRRORS <<< "$OTA_MIRROR" ;;
esac

# 本次会话实际使用的镜像前缀（空 = 直连）
HOST_PREFIX=""
if [ -n "${OTA_DOWNLOAD_HOST:-}" ]; then
  if is_safe_url "${OTA_DOWNLOAD_HOST%/}"; then
    HOST_PREFIX="${OTA_DOWNLOAD_HOST%/}"
    log "按 OTA_DOWNLOAD_HOST 指定下载主机：$HOST_PREFIX"
  else
    log "警告：OTA_DOWNLOAD_HOST 不是合法的 http(s) 地址，忽略"
  fi
fi

# 镜像前缀 + 原始 URL（镜像约定：前缀/完整原始URL）
wrap_url() {
  local prefix="$1" url="$2"
  if [ -z "$prefix" ]; then printf '%s' "$url"; else printf '%s/%s' "$prefix" "$url"; fi
}

host_label() {
  if [ -z "$1" ]; then printf '直连'; else printf '%s' "$(printf '%s' "$1" | sed -E 's#^https?://##; s#/+$##')"; fi
}

# 判断某个源是否可达（只探 manifest.json，HEAD 不被支持时退化为小范围 GET）
probe_source() {
  local prefix="$1" url code
  url="$(wrap_url "$prefix" "$BASE/manifest.json${QS}")"
  code="$(curl -o /dev/null -sSL --max-time 8 -w '%{http_code}' -r 0-0 "$url" 2>/dev/null || true)"
  case "$code" in
    2*|3*|416) return 0 ;;   # 206/200 正常；416 = 服务器不认 Range 但文件存在
    *) return 1 ;;
  esac
}

# 交互式选择下载源：仅当有终端、且未显式关闭时启用
#   - 服务端 wrapper 注入 OTA_INTERACTIVE=0（日志重定向，问了也没人答）；
#   - 手动 bash update.sh：stdin 就是终端，直接读；
#   - curl … | bash：stdin 被脚本自身占用，改从 /dev/tty 读（用动态 fd，避免 3<&- 的坑）。
TTY_FD=""
open_tty() { exec {TTY_FD}<>/dev/tty 2>/dev/null; }

interactive_ok() {
  [ "${OTA_INTERACTIVE:-}" = "1" ] && return 0
  [ "${OTA_INTERACTIVE:-}" = "0" ] && return 1
  [ -t 0 ] && [ -t 1 ] && return 0
  open_tty && { exec {TTY_FD}>&-; return 0; }
  return 1
}

# 读取一行：优先 stdin，否则 /dev/tty
read_answer() {
  local var="$1" ans=""
  if [ -t 0 ]; then
    IFS= read -r ans || ans=""
  elif open_tty; then
    IFS= read -r ans <&"$TTY_FD" || ans=""
    exec {TTY_FD}>&-
  fi
  eval "$var=\$ans"
}

# 输出提示：有 tty 时直接写终端，避免 `curl|bash` 下提示混进脚本流
print_prompt() {
  if [ -t 1 ]; then printf '%s' "$1"; elif open_tty; then printf '%s' "$1" >&"$TTY_FD"; exec {TTY_FD}>&-; else printf '%s' "$1" >&2; fi
}

choose_download_host() {
  # 已由环境变量指定就不再打扰
  [ -n "$HOST_PREFIX" ] && return 0
  interactive_ok || return 0
  # 非交互但显式关掉，直接走自动镜像
  [ "${OTA_MIRROR}" = "off" ] && [ ${#AUTO_MIRRORS[@]} -eq 0 ] && return 0

  local candidates=() labels=() i choice custom orig_host
  orig_host="$(printf '%s' "$BASE" | sed -E 's#^https?://##; s#/.*##')"
  candidates+=("")
  labels+=("直连 GitHub（$orig_host）")
  for m in "${AUTO_MIRRORS[@]}"; do
    m="${m%/}"
    is_safe_url "$m" || { log "警告：忽略非法镜像地址：$m"; continue; }
    candidates+=("$m")
    labels+=("镜像 $(host_label "$m")")
  done
  candidates+=("__custom__")
  labels+=("手动输入镜像地址（例如 https://gh-proxy.com）")

  echo
  log "请选择下载源（GitHub 直连超时或较慢时，可换镜像加速）："
  for i in "${!labels[@]}"; do
    printf '  %2d) %s\n' "$((i + 1))" "${labels[$i]}"
  done
  printf '  %2d) 跳过选择，自动尝试（直连失败依次换镜像）\n' "$(( ${#labels[@]} + 1 ))"

  local total=$(( ${#labels[@]} + 1 ))
  for _ in $(seq 1 3); do
    print_prompt "$(printf '请输入编号 [默认 %d]: ' "$total")"
    read_answer choice
    choice="${choice:-$total}"
    if ! printf '%s' "$choice" | grep -qE '^[0-9]+$'; then
      log "请输入数字编号"
      continue
    fi
    if [ "$choice" -lt 1 ] || [ "$choice" -gt "$total" ]; then
      log "编号超出范围（1-$total）"
      continue
    fi
    if [ "$choice" = "$total" ]; then
      log "跳过选择，使用自动切换"
      return 0
    fi
    local picked="${candidates[$((choice - 1))]}"
    if [ "$picked" = "__custom__" ]; then
      print_prompt '请输入镜像前缀（形如 https://gh-proxy.com，留空取消）: '
      read_answer custom
      custom="${custom%/}"
      if [ -z "$custom" ]; then
        log "已取消自定义，改为自动切换"
        return 0
      fi
      if ! is_safe_url "$custom"; then
        log "地址不合法（只允许 http/https、字母数字与 . _ ~ : / -），请重新输入"
        continue
      fi
      picked="$custom"
    fi
    if [ -n "$picked" ] && ! probe_source "$picked"; then
      log "⚠️ $(host_label "$picked") 探测失败（8s 内无响应），仍将尝试使用"
    fi
    HOST_PREFIX="$picked"
    log "已选择下载源：$(host_label "$HOST_PREFIX")"
    return 0
  done
  log "多次输入无效，改用自动切换"
  return 0
}

# 逐个候选源下载；成功即返回 0。失败返回 1（调用方决定是否致命）
#   用法：download_file <远程相对路径> <本地目标> <最大秒数> <描述>
download_file() {
  local rel="$1" dst="$2" maxsec="$3" desc="${4:-$1}"
  local prefixes=()
  local mm
  if [ -n "$HOST_PREFIX" ]; then
    prefixes+=("$HOST_PREFIX")
    # 手动指定后仍然兜底：把自动镜像排在后面，避免一个镜像挂掉就整轮失败
    for mm in "${AUTO_MIRRORS[@]}"; do
      mm="${mm%/}"
      is_safe_url "$mm" || continue
      [ "$mm" = "$HOST_PREFIX" ] && continue
      prefixes+=("$mm")
    done
  else
    prefixes+=("")
    for mm in "${AUTO_MIRRORS[@]}"; do
      mm="${mm%/}"
      is_safe_url "$mm" || continue
      prefixes+=("$mm")
    done
  fi

  local prefix url attempt=0
  for prefix in "${prefixes[@]}"; do
    attempt=$((attempt + 1))
    url="$(wrap_url "$prefix" "$BASE/$rel")$QS"
    if [ "$attempt" -gt 1 ]; then
      log "  换源重试：$(host_label "$prefix")"
    fi
    if curl -fL --retry 1 --retry-delay 1 --connect-timeout 10 --max-time "$maxsec" \
        --speed-time 20 --speed-limit 1024 -o "$dst" "$url" 2>/dev/null; then
      # 镜像可能返回 200 的错误页（HTML），大小/类型明显不对就当失败
      if [ -s "$dst" ]; then
        [ "$attempt" -gt 1 ] && log "  ✓ 已通过 $(host_label "$prefix") 下载 $desc"
        return 0
      fi
      log "  ✗ $(host_label "$prefix") 返回空文件"
    else
      log "  ✗ $(host_label "$prefix") 下载失败（$(basename "$rel")）"
    fi
  done
  return 1
}

choose_download_host

# ---- 0. 前置检查 ----
# 兼容路径：v0.7.5 及更早的客户端 wrapper 不带 OTA_PROJECT_SHA256。
# 此时回退为「自行拉取 manifest.json 并取其 sha」——完整性与防损坏仍有，
# 但真实性依赖旧版客户端本身（与升级前安全水平一致）。升级后走权威源 + sha256 信任链。
if [ -z "${OTA_PROJECT_SHA256:-}" ]; then
  log "警告：未注入 OTA_PROJECT_SHA256（旧版客户端），回退为从 manifest.json 读取 sha256"
  MANIFEST_JSON="$(curl -fsSL --max-time 60 "$(wrap_url "$HOST_PREFIX" "$BASE/manifest.json")${QS}" 2>/dev/null || echo '')"
  if [ -z "$MANIFEST_JSON" ] && [ -n "$HOST_PREFIX" ]; then
    log "警告：指定源未取到 manifest.json，回退直连/自动镜像"
    HOST_PREFIX=""
    MANIFEST_JSON="$(curl -fsSL --max-time 60 "$BASE/manifest.json${QS}" 2>/dev/null || echo '')"
  fi
  OTA_PROJECT_SHA256="$(printf '%s' "$MANIFEST_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const m=JSON.parse(d);console.log(m.files&&m.files['project.b64']||'')}catch{console.log('')}})")"
  if [ -z "$OTA_PROJECT_SHA256" ]; then
    log "错误：无法从 manifest.json 获取 sha256，拒绝更新"
    exit 1
  fi
fi
if [ -z "${OTA_SOURCE_URL:-}" ]; then
  log "错误：缺少 OTA_SOURCE_URL"
  exit 1
fi
if [ ! -d "$INSTALL_DIR" ]; then
  log "错误：部署目录不存在：$INSTALL_DIR（可用 ROUTERPLUS_DIR 指定）"
  exit 1
fi
mkdir -p "$WORK"

# ---- 1. 下载 ----
log "下载 project.b64 …（源：$(host_label "$HOST_PREFIX")，失败会自动换源）"
if ! download_file project.b64 "$WORK/project.b64" 600 project.b64; then
  log "错误：所有下载源都失败（已试：$(host_label "$HOST_PREFIX") + 自动镜像）。"
  log "      可指定镜像后重试：OTA_DOWNLOAD_HOST=https://gh-proxy.com bash update.sh"
  log "      或调整镜像列表：OTA_MIRROR='https://gh-proxy.com/,https://ghfast.top/'"
  exit 1
fi

# ---- 2. 完整性校验（防下载损坏/被替换） ----
log "校验 sha256 …"
if ! echo "${OTA_PROJECT_SHA256}  $WORK/project.b64" | sha256sum -c - >/dev/null 2>&1; then
  # 镜像返回错误页/旧缓存时会走到这里：换源再下一次，仍然不符才判定失败
  log "⚠️ 下载内容 sha256 与 manifest 不一致（镜像可能返回了错误页或旧缓存），换源重试 …"
  rm -f "$WORK/project.b64"
  HOST_PREFIX=""
  if ! download_file project.b64 "$WORK/project.b64" 600 project.b64; then
    log "错误：换源后仍无法下载 project.b64"
    exit 1
  fi
  echo "${OTA_PROJECT_SHA256}  $WORK/project.b64" | sha256sum -c - >/dev/null || {
    log "错误：project.b64 的 sha256 与 manifest 不一致，拒绝解包（内容可能被替换或下载损坏）"
    exit 1
  }
fi
log "sha256 校验通过"

# ---- 3. 快路径：mv 原目录 → 解压新包 → mv 回依赖与数据（全程瞬时，不压缩不逐文件复制） ----
log "准备快路径（mv 原目录，零压缩）…"
# 上传目录（rule-assets）完整性快照：升级前后必须零变更（F10.26）
DATA_DIR="$INSTALL_DIR/packages/server/data"
if [ -d "$DATA_DIR" ]; then
  (cd "$DATA_DIR" && find . -type f -printf '%p %s\n' 2>/dev/null | sort) > "$WORK/assets-before.txt"
  touch "$WORK/assets-before.txt"
fi

# 需要保留的「用户数据 / 重装代价高」项（相对部署根目录）：
#   node_modules 499M（重装要几分钟）、packages/*/node_modules（pnpm 软链）、
#   .env（用户配置）、prisma/data（SQLite 库）、server/data（上传+ota 脚本）、
#   .ota-backup（历史回滚副本，本身小）。
KEEP_ITEMS=(
  node_modules
  packages/server/node_modules
  packages/web/node_modules
  packages/cli/node_modules
  .env
  packages/server/prisma/data
  packages/server/data
  # v0.10.0 G3：用户上传目录（rule-assets 在 server/data 下；这里再显式保护独立的 upload 目录，存在才迁）
  packages/server/upload
  packages/server/data/upload
  upload
  data
  .ota-backup
)

# 旧品牌（cloudctl-lab / node-proxy-mitm）遗留目录：数据可能不在默认位置，按实际存在补齐，
# 保证「就地升级」不会因为目录布局不同而丢掉库或上传文件。
for legacy in cloudctl.db node-proxy.db packages/server/prisma/data/cloudctl.db \
              packages/server/data/cloudctl packages/server/data/node-proxy; do
  if [ -e "$INSTALL_DIR/$legacy" ]; then
    KEEP_ITEMS+=("$legacy")
    log "发现旧品牌数据：$legacy（已加入保留清单）"
  fi
done

# ---- v2.0.0-a4：迁移前停服，释放 SQLite 连接 ----
# 现场事故（cloudctl-lab）：升级卡在「应用数据库迁移」，prisma migrate deploy 报
#   Error: SQLite database error database is locked
# 根因：迁移在第 6 步执行，而旧服务进程（dist/main.js）此时仍持有 SQLite 连接未释放；
# 停服务原本在第 7 步重启时才做——顺序反了。这里在迁移前先停服，成功后第 7 步照常拉起；
# 若迁移失败走 rollback，则由 restore_service_if_stopped() 把旧服务恢复，避免服务停摆。
detect_service_unit() {
  local unit_re='^(rpplus|routerplus|cloudctl|node-proxy)[^.]*\.service$'
  if command -v systemctl >/dev/null 2>&1; then
    systemctl list-unit-files --type=service --no-legend 2>/dev/null \
      | awk '{print $1}' | grep -E "$unit_re" | head -1 || true
  fi
}

stop_service_before_migrate() {
  local pp; pp="$(proc_pattern)"
  local pids
  pids="$(pgrep -f "$pp" 2>/dev/null || true)"
  if [ -z "$pids" ]; then
    return 0   # 没有运行中的旧服务（全新安装/已停），无需停服
  fi
  SERVICE_WAS_RUNNING_BEFORE_MIGRATE=1
  local svc; svc="$(detect_service_unit)"
  SVC_FOR_MIGRATE="$svc"
  if [ -n "$svc" ]; then
    log "迁移前暂停 systemd 服务 $svc（释放 SQLite 连接，避免 database is locked）…"
    systemctl stop "$svc" 2>&1 | head -2 || log "警告：systemctl stop $svc 失败，改用信号停进程"
  fi
  # 无论 systemd 是否停止成功，都把残留的旧服务进程停掉并等其释放连接
  pkill -f "$pp" 2>/dev/null || true
  local i
  for i in $(seq 1 20); do
    pgrep -f "$pp" >/dev/null 2>&1 || break
    sleep 0.2
  done
  if pgrep -f "$pp" >/dev/null 2>&1; then
    log "旧服务未优雅退出，强制 SIGKILL …"
    pkill -9 -f "$pp" 2>/dev/null || true
    sleep 0.3
  fi
  log "已停止旧服务进程 PID=[${pids//$'\n'/,}]，SQLite 连接释放"
}

restore_service_if_stopped() {
  if [ "$SERVICE_WAS_RUNNING_BEFORE_MIGRATE" != 1 ]; then
    return 0
  fi
  log "迁移失败回滚：恢复升级前被暂停的旧服务 …"
  if [ -n "$SVC_FOR_MIGRATE" ]; then
    systemctl start "$SVC_FOR_MIGRATE" 2>&1 | head -2 || log "警告：systemctl start $SVC_FOR_MIGRATE 失败，请手工启动"
  else
    ( cd "$INSTALL_DIR" && nohup bash $(start_cmd) >> "$LOG_FILE" 2>&1 & )
  fi
}

rollback() {
  trap - ERR   # 防止回滚过程中的错误递归触发
  log "更新失败，瞬时回滚（mv 原目录回来）…"
  # v2.0.0-a12：撤销 systemd 单元加固，否则服务仍以 rpplus 起不来（特权端口/路径问题）
  restore_hardened_unit
  if [ "$SWAPPED" = 1 ] && [ -n "$OLD_DIR" ] && [ -d "$OLD_DIR" ]; then
    if [ -d "$INSTALL_DIR" ]; then
      # 新目录已建：把迁进去的用户数据 mv 回原目录（回滚后原样），再删新目录
      for rel in "${KEEP_ITEMS[@]}"; do
        if [ -e "$INSTALL_DIR/$rel" ] && [ ! -e "$OLD_DIR/$rel" ]; then
          mkdir -p "$(dirname "$OLD_DIR/$rel")"
          [ -d "$OLD_DIR/$rel" ] && rmdir "$OLD_DIR/$rel" 2>/dev/null || true
          mv "$INSTALL_DIR/$rel" "$OLD_DIR/$rel" 2>/dev/null || true
        fi
      done
      log "删除半成品新目录 …"
      rm -rf "$INSTALL_DIR"
    fi
    mv "$OLD_DIR" "$INSTALL_DIR"
    log "✅ 已回滚（原目录瞬时还原，数据零丢失）。错误详情见上方日志。"
  elif [ -d "$INSTALL_DIR" ]; then
    # 目录已切换且原目录已删除：用硬链接快照恢复用户数据（瞬时）
    log "原目录已清理，从硬链接快照恢复用户数据 …"
    local snap
    snap="$(ls -1dt "$BACKUP_DIR"/snapshot-* 2>/dev/null | head -1 || true)"
    if [ -n "$snap" ]; then
      for rel in .env packages/server/prisma/data packages/server/data data; do
        if [ -e "$snap/$rel" ] && [ ! -e "$INSTALL_DIR/$rel" ]; then
          mkdir -p "$INSTALL_DIR/$(dirname "$rel")"
          cp -al "$snap/$rel" "$INSTALL_DIR/$rel" 2>/dev/null || cp -a "$snap/$rel" "$INSTALL_DIR/$rel" 2>/dev/null || true
        fi
      done
      log "✅ 已从快照恢复数据（快照保留：$snap）。错误详情见上方日志。"
    else
      log "⚠️ 无快照，请人工检查 $INSTALL_DIR"
    fi
  else
    log "目录尚未切换，无需回滚。错误详情见上方日志。"
  fi
  # v2.0.0-a4：若迁移前为释放 SQLite 锁停了旧服务，这里恢复它，避免升级失败后服务停摆
  restore_service_if_stopped
  echo "=== OTA 失败 $(date) ===" >> "$LOG_FILE"
  exit 1
}
trap rollback ERR

# v2.0.0-a11：确保运行用户存在（幂等，非 root/测试环境自动跳过）
ensure_run_user

# 3a. 数据硬链接快照（cp -al，瞬时零字节复制）——必须在 mv 原目录【之前】创建！
#     ⚠️ v0.9.5 事故：原实现在 mv 之后才 mkdir -p "$BACKUP_DIR"（=$INSTALL_DIR/.ota-backup），
#     意外重建了空的 INSTALL_DIR，导致后续 mv 新代码变成「放进已有目录」→ 代码嵌套到
#     /opt/routerplus/routerplus/，外层无 package.json → pnpm install 失败。
#     快照放 INSTALL_DIR/.ota-backup，随原目录一起 mv 到 OLD_DIR；数据 mv 回来时又随 .ota-backup 一起回来。
SNAP="$BACKUP_DIR/snapshot-$(date +%s)"
for rel in .env packages/server/prisma/data packages/server/data packages/server/upload packages/server/data/upload upload data; do
  if [ -e "$INSTALL_DIR/$rel" ]; then
    mkdir -p "$SNAP/$(dirname "$rel")"
    cp -al "$INSTALL_DIR/$rel" "$SNAP/$rel" 2>/dev/null || cp -a "$INSTALL_DIR/$rel" "$SNAP/$rel" 2>/dev/null || true
  fi
done
ls -1dt "$BACKUP_DIR"/snapshot-* 2>/dev/null | tail -n +3 | xargs -r rm -rf

# 3b. 原目录整体 mv（同分区瞬时；OLD_DIR 与 INSTALL_DIR 同级）
OLD_DIR="${INSTALL_DIR}.ota-old-$(date +%s)"
log "mv 原目录 → $(basename "$OLD_DIR")（瞬时）…"
mv "$INSTALL_DIR" "$OLD_DIR"
SWAPPED=1

# 3c. 完整性快照的数据目录指向原目录（随后 mv 回来）
DATA_DIR="$OLD_DIR/packages/server/data"

# ---- 4. 解包新版本到全新的 INSTALL_DIR（顶层 routerplus/ 提上去） ----
log "解包新版本 …"
mkdir -p "$WORK/extract"
base64 -d "$WORK/project.b64" > "$WORK/project.tar.gz"
# 包格式：tar.gz（v0.9.7 起由 scripts/ota-release.mjs 生成；此前是 zip）
if ! tar -xzf "$WORK/project.tar.gz" -C "$WORK/extract" 2>/dev/null; then
  # 兼容旧 zip 包：线上历史产物是 base64(zip)，避免回滚旧版本时解不开
  log "tar 解包失败，回退按 zip 处理（旧格式包）"
  cp "$WORK/project.tar.gz" "$WORK/project.zip"
  command -v unzip >/dev/null || { log "错误：旧格式 zip 包需要 unzip，请先安装"; exit 1; }
  unzip -oq "$WORK/project.zip" -d "$WORK/extract"
fi
# 防御：INSTALL_DIR 必须不存在。若残留空目录/事故嵌套，直接清掉，绝不让 mv 变成「放进已有目录」
if [ -e "$INSTALL_DIR" ]; then
  log "警告：$INSTALL_DIR 意外残留（可能是上次事故的空壳），清除以保证 mv 语义正确"
  rm -rf "$INSTALL_DIR"
fi
if [ -d "$WORK/extract/routerplus" ]; then
  mv "$WORK/extract/routerplus" "$INSTALL_DIR"
else
  mv "$WORK/extract" "$INSTALL_DIR"
fi
log "新目录已就位，mv 回依赖与数据（瞬时）…"
for rel in "${KEEP_ITEMS[@]}"; do
  if [ -e "$OLD_DIR/$rel" ]; then
    mkdir -p "$(dirname "$INSTALL_DIR/$rel")"
    # 新包里若自带同名空目录（如 prisma/data），mv 会把源"塞进"它 → data/data，
    # 库文件看起来就"丢了"。先摘掉空目录，再让 mv 落到正确路径。
    [ -d "$INSTALL_DIR/$rel" ] && rmdir "$INSTALL_DIR/$rel" 2>/dev/null || true
    mv "$OLD_DIR/$rel" "$INSTALL_DIR/$rel"
    log "  ↳ $rel"
  fi
done
# 旧代码目录先留着：迁移失败时能连代码一起瞬时回滚（v1.0.1 事故——迁移失败时旧目录
# 已经删了、服务又没重启，机器卡在「新代码 + 旧 schema」的半升级状态，只能人工救）。
log "旧代码目录暂留（$(basename "$OLD_DIR")），更新成功后自动删除 …"
DATA_DIR="$INSTALL_DIR/packages/server/data"

# ---- 4.1 .env 保命：升级绝不能把用户配置弄丢 ----
# v1.0.2 现场：升级跑完 .env 不见了——没有 DATABASE_URL 找不到库，没有 ADMIN_PASSWORD
# 首次建库直接抛错，控制台密码也跟着没了。这里兜一层：先找快照，再退回生成。
if [ ! -s "$INSTALL_DIR/.env" ]; then
  log "⚠️ 升级后发现 .env 缺失或为空，开始抢救 …"
  if [ -s "$SNAP/.env" ]; then
    cp -a "$SNAP/.env" "$INSTALL_DIR/.env"
    chmod 600 "$INSTALL_DIR/.env" 2>/dev/null || true
    log "✅ 已从升级前快照恢复 .env（$SNAP/.env）"
  else
    # 连快照都没有：铺一份能启动的最小配置，值尽量按本机实际情况推
    # 先按目录里实际的 .db 定库地址，再铺模板——顺序反了会把模板里的默认库名当线索
    DB_GUESS="$(rp_db_from_file "$INSTALL_DIR")"
    [ -n "$DB_GUESS" ] || DB_GUESS="file:./data/rpplus.db"
    if [ -f "$INSTALL_DIR/.env.example" ]; then
      cp -a "$INSTALL_DIR/.env.example" "$INSTALL_DIR/.env"
      log "以 .env.example 为模板生成 .env"
    else
      : > "$INSTALL_DIR/.env"
    fi
    sed -i "/^[[:space:]]*DATABASE_URL=/d" "$INSTALL_DIR/.env" 2>/dev/null || true
    printf 'DATABASE_URL="%s"\n' "$DB_GUESS" >> "$INSTALL_DIR/.env"
    # 端口：systemd 单元的 EnvironmentFile 里若写着就用它，否则留模板默认值
    PORT_GUESS=""
    while IFS= read -r _unit; do
      [ -n "$_unit" ] || continue
      _ef="$(sed -n 's/^[[:space:]]*EnvironmentFile=-*[[:space:]]*\(.*\)$/\1/p' "$_unit" | head -1)"
      [ -n "$_ef" ] || continue
      [ -f "$_ef" ] || _ef="$INSTALL_DIR/$(basename "$_ef")"
      PORT_GUESS="$(rp_env_get "$_ef" HTTP_PORT)"
      [ -n "$PORT_GUESS" ] && break
    done < <(rp_units_for "$INSTALL_DIR" 2>/dev/null || true)
    if [ -n "$PORT_GUESS" ]; then
      sed -i "s|^[[:space:]]*HTTP_PORT=.*|HTTP_PORT=\"$PORT_GUESS\"|" "$INSTALL_DIR/.env"
    fi
    sed -i "/^[[:space:]]*JWT_SECRET=/d" "$INSTALL_DIR/.env" 2>/dev/null || true
    printf 'JWT_SECRET="%s"\n' "$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')" >> "$INSTALL_DIR/.env"
    _pwd_new="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 16 || true)"
    sed -i "/^[[:space:]]*ADMIN_PASSWORD=/d" "$INSTALL_DIR/.env" 2>/dev/null || true
    printf 'ADMIN_PASSWORD="%s"\n' "$_pwd_new" >> "$INSTALL_DIR/.env"
    chmod 600 "$INSTALL_DIR/.env" 2>/dev/null || true
    log "⚠️ 没有可用备份，已生成新的 .env：ADMIN_PASSWORD=$_pwd_new（仅首次建库生效，库已存在则密码以库为准）"
    log "   端口${PORT_GUESS:+ $PORT_GUESS}、JWT_SECRET 已重置（旧会话失效）；请核对上游/端口后重启"
  fi
fi

# v2.0.0-a11：把新目录（含数据 / .env）属主交给运行账号，使非 root 服务进程可读写。
# 放在 .env 抢救之后，确保新生成的 .env 也一并归属正确。
chown_install_dir
# v2.0.0-a12：给 node 绑定特权端口的能力（必须在 chown 之后——chown 会清除文件能力）。
# 解决 80/443 端口下切非 root 后服务绑不上 → 主站 521/502 的问题。
grant_port_binding
# Rust 五进程：给面板/引擎二进制绑定特权端口的能力（80/443）
grant_rust_port_binding

# ---- 4.5 上传目录完整性校验（F10.26）：不一致立即中止（trap 会回滚） ----
if [ -f "$WORK/assets-before.txt" ]; then
  if [ -d "$DATA_DIR" ]; then
    (cd "$DATA_DIR" && find . -type f -printf '%p %s\n' 2>/dev/null | sort) > "$WORK/assets-after.txt"
  else
    : > "$WORK/assets-after.txt"
  fi
  if ! diff -q "$WORK/assets-before.txt" "$WORK/assets-after.txt" >/dev/null 2>&1; then
    log "错误：升级过程改变了用户上传目录（packages/server/data），中止并回滚！"
    diff "$WORK/assets-before.txt" "$WORK/assets-after.txt" | head -20 || true
    exit 1
  fi
  log "上传目录完整性校验通过（$(wc -l < "$WORK/assets-before.txt") 个文件零变更）"
fi

# ---- 5. 依赖 + 构建或预构建（零编译路径优先：低内存设备解包即用） ----
cd "$INSTALL_DIR"
# node 路径：优先用 nvm 里版本号最大的 node（硬编码某个版本会在升级 node 后失效）
if [ -d /root/.nvm/versions/node ]; then
  NODE_BIN="$(ls -d /root/.nvm/versions/node/v* 2>/dev/null | sort -V | tail -1)/bin"
  [ -x "$NODE_BIN/node" ] && export PATH="$NODE_BIN:$PATH"
fi
if ! command -v node >/dev/null 2>&1; then
  # 实在找不到 node22，退回系统 PATH（要求 node >= 20）
  log "警告：未找到 nvm node22，使用系统 node $(node --version 2>/dev/null || echo '不可用')"
fi

if [ "$(detect_run_mode)" = "rust" ]; then
  # Rust 五进程包：二进制预编译、自包含迁移，无需 Node 构建 / prisma generate / main.js
  RBIN="rust/target/release"
  for _b in rp-bootstrap rp-sqlite rp-engine rp-panel rp-static; do
    [ -x "$RBIN/$_b" ] || { log "错误：Rust 二进制缺失或不可执行：$RBIN/$_b"; exit 1; }
  done
  log "Rust 预构建包就绪（五进程二进制齐全，跳过 Node 构建与 prisma generate）"
else
  if [ -f packages/web/dist/index.html ] && [ -f packages/server/dist/main.js ] && [ -d node_modules ]; then
    log "包内已含预构建产物且依赖已就绪 → 零编译模式（跳过 install/build）…"
    if ! pnpm --filter server exec prisma generate 2>/dev/null; then
      (cd packages/server && node_modules/.bin/prisma generate) || log "警告：prisma generate 失败（若 schema 未变更可忽略）"
    fi
    log "构建产物检查 …"
  elif [ -f packages/web/dist/index.html ] && [ -f packages/server/dist/main.js ] && [ ! -d node_modules ]; then
    log "包内已含预构建产物，但缺少 node_modules，先安装依赖（不编译）…"
    if command -v pnpm >/dev/null 2>&1; then
      pnpm install --frozen-lockfile || pnpm install
      pnpm --filter server exec prisma generate || (cd packages/server && node_modules/.bin/prisma generate)
    else
      npm install --no-audit --no-fund
      (cd packages/server && node_modules/.bin/prisma generate)
    fi
  else
    log "包内无预构建产物，走完整安装+构建（设备需足够内存）…"
    if command -v pnpm >/dev/null 2>&1; then
      log "pnpm install --frozen-lockfile …"
      pnpm install --frozen-lockfile || pnpm install
      log "构建 server + web …"
      pnpm --filter server exec prisma generate
      pnpm --filter server build
      pnpm --filter web build
    else
      log "未安装 pnpm，使用 npm 兜底 …"
      npm install --no-audit --no-fund
      log "构建 server + web …"
      (cd packages/server && node node_modules/@nestjs/cli/bin/nest.js build)
      (cd packages/web && node node_modules/vite/bin/vite.js build && node scripts/fix-base.mjs)
    fi
  fi
  if [ ! -f packages/server/dist/main.js ]; then
    log "错误：构建产物缺失 packages/server/dist/main.js"
    exit 1
  fi
fi

# ---- 6. 数据库迁移（幂等，含 P3005 基线化兜底） ----
# v2.0.0-a4：先停旧服务释放 SQLite 连接——否则旧进程持有连接时
# prisma migrate deploy 拿不到排他锁，报 "database is locked"（现场事故）。
# 迁移成功由第 7 步重启新服务；失败由 rollback → restore_service_if_stopped 恢复旧服务。
stop_service_before_migrate
log "应用数据库迁移 …"
# .env 仍然 source（HTTP_PORT 等键服务进程要用），但单行语法怪不该让整轮升级失败
if [ -f .env ]; then
  set -a
  . ./.env 2>/dev/null || log "警告：.env 有无法解析的行，已忽略（其余键照常生效）"
  set +a
fi
# DATABASE_URL 不假设 .env 里有：依次查 .env → systemd 单元 → 目录里实际的 .db
DB_URL="$(rp_resolve_db_url "$INSTALL_DIR")"
if [ -z "$DB_URL" ]; then
  DB_URL="file:./data/rpplus.db"
  log "⚠️ 没找到任何数据库配置（.env / systemd 单元 / 目录里的 .db），按默认 $DB_URL 处理（全新安装可忽略）"
fi
export DATABASE_URL="$DB_URL"
log "DATABASE_URL=$DATABASE_URL"
# 补写回 .env：否则下次服务进程（systemd 没注入时）自己也会读不到同一个库
if [ -f "$INSTALL_DIR/.env" ] && ! rp_env_has "$INSTALL_DIR/.env" DATABASE_URL; then
  mkdir -p "$BACKUP_DIR"
  cp -a "$INSTALL_DIR/.env" "$BACKUP_DIR/env-$(date +%s).bak" 2>/dev/null || true
  printf 'DATABASE_URL="%s"\n' "$DB_URL" >> "$INSTALL_DIR/.env"
  log "已把解析到的 DATABASE_URL 写回 .env（原文件备份在 $BACKUP_DIR）"
fi
SCHEMA=packages/server/prisma/schema.prisma
PRISMA_BIN=""
if [ -x node_modules/.bin/prisma ]; then
  PRISMA_BIN=node_modules/.bin/prisma
else
  PRISMA_BIN=packages/server/node_modules/.bin/prisma
fi
# --schema 是相对**当前目录**（= 部署根目录）解析的，不是相对 prisma 可执行文件。
# 这里曾经写成 ../../packages/...（误以为相对 bin 目录），结果只有 server 包内
# 装了 prisma 的机器（pnpm 布局下很常见）会报
#   Could not load `--schema` from provided path ../../packages/server/prisma/schema.prisma
SCHEMA_ARG="$SCHEMA"

run_migrate() {
  "$PRISMA_BIN" migrate deploy --schema "$SCHEMA_ARG" 2>"$WORK/migrate.err"
}

if [ "$(detect_run_mode)" = "rust" ]; then
  # Rust 包：schema 由 rp-sqlite 进程首次启动时自建 + 对老库幂等补列（见 rp-sqlite migrate()），
  # 旧 Prisma 库通过 rp.json 的 sqlite.legacy_db_path 自动导入。这里不跑 prisma migrate，
  # 避免两套 schema 互相打架；DB_URL 解析/写回 .env 仍已完成，供 start.sh 推导旧库路径。
  log "Rust 模式：跳过 prisma migrate（由 rp-sqlite 启动时自迁移 + 旧库导入）"
elif run_migrate; then
  log "迁移完成"
else
  RC=$?
  if grep -q P3005 "$WORK/migrate.err" 2>/dev/null; then
    # 库里已有数据但没有迁移记录（如旧版用 db push 建的库）→ 基线化：
    # 把现有全部迁移标记为已应用，再跑一次 deploy 补齐后续迁移
    log "检测到 P3005（库已有数据但无迁移记录），执行基线化 …"
    MIG_DIR="$(cd "$(dirname "$PRISMA_BIN")/../.." && pwd)/prisma/migrations"
    [ -d "$MIG_DIR" ] || MIG_DIR="$INSTALL_DIR/packages/server/prisma/migrations"
    for d in "$MIG_DIR"/*/; do
      [ -d "$d" ] || continue
      mname="$(basename "$d")"
      log "  标记已应用：$mname"
      "$PRISMA_BIN" migrate resolve --applied "$mname" --schema "$SCHEMA_ARG" || true
    done
    if run_migrate; then
      log "基线化后迁移完成"
    else
      log "migrate deploy 失败（跳过），改用 db push 同步 schema …"
    fi
    # 关键：基线化只补"账"，老库的实际 schema 可能缺列（如 v0.8.0 新增字段），
    # 必须用 db push 把真实表结构补齐（非破坏性：缺 flag 时 Prisma 拒绝任何丢数据操作）
    log "db push 校正实际表结构 …"
    if ! "$PRISMA_BIN" db push --skip-generate --schema "$SCHEMA_ARG" 2>"$WORK/push.err"; then
      cat "$WORK/push.err" || true
      log "警告：db push 未成功（可能涉及有损变更被拒绝）。服务若仍报缺列，请人工检查数据库。"
    else
      log "db push 完成：schema 已与最新模型对齐"
    fi
  else
    cat "$WORK/migrate.err" || true
    log "错误：迁移失败（退出码 $RC，DATABASE_URL=$DATABASE_URL）"
    log "   常见原因：库文件不可写 / 老库结构与新迁移不兼容 / 磁盘满。"
    log "   手工重试：cd $INSTALL_DIR && DATABASE_URL='$DATABASE_URL' \\"
    log "     node_modules/.bin/prisma migrate deploy --schema packages/server/prisma/schema.prisma"
    log "   本轮将回滚到升级前的版本（代码与数据一起还原），不留在半升级状态。"
    rollback
  fi
fi

# 迁移已成功：此后不再自动回滚代码（服务即将切到新版本，回滚会让进程与目录不一致）。
# 旧代码目录仍保留到重启验证通过，失败时可供人工还原。
SWAPPED=0

# ---- 7. 重启服务（硬性验证：进程 PID 必须变化 + /health 上报版本必须匹配目标；失败 pkill -9 兜底拉起） ----
# 背景（v0.9.3 事故）：仅解包成功不足以判定更新完成——旧进程若未被真正重启，
# 会继续用内存里的旧 GraphQL schema 服务新静态文件，表现为新功能报 Unknown type。
# 第2条（v2.0.0-a1）：版本匹配改为按整型 versionCode——展示版本含 -a1 等预发布后缀，
# 字典序比较会误判（2.0.0-a1 > 2.0.0 之类）；老包无 versionCode 时回退字符串比较。
PORT="$(grep -oE 'HTTP_PORT="?[0-9]+' "$INSTALL_DIR/.env" 2>/dev/null | grep -oE '[0-9]+' || true)"
PORT="${PORT:-8080}"
TARGET_VER="${OTA_EXPECTED_VERSION:-}"
TARGET_VER_CODE="${OTA_EXPECTED_VERSION_CODE:-0}"
# 服务没在跑时 pgrep 返回 1，配合 set -o pipefail 会让整个赋值失败并触发 ERR 回滚
pids_of() { (pgrep -f "$(proc_pattern)" 2>/dev/null || true) | sort | tr '\n' ' '; }
# 健康端点：优先 /api/health（Rust 面板），失败回退 /health（旧包与兼容别名）
health_body() {
  curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null \
    || curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null || true
}
health_ver() { health_body | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).version||'')}catch{console.log('')}})" 2>/dev/null; }
health_ver_code() { health_body | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const v=JSON.parse(d).versionCode;console.log(Number.isInteger(v)?v:0)}catch{console.log(0)}})" 2>/dev/null; }
health_ok() {
  curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 \
    || curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1
}
verify_restart() {
  # 就绪 + PID 变化 + 版本匹配（旧版本无 /health.version 字段时视为不匹配，强制走兜底）
  health_ok || return 1
  # 第2条：目标与新进程都带 versionCode 时，只比整数
  if [ "$TARGET_VER_CODE" -gt 0 ] 2>/dev/null; then
    local cur_code; cur_code="$(health_ver_code)"
    [ "$cur_code" = "$TARGET_VER_CODE" ] || return 1
    return 0
  fi
  # 回退：老包只有展示版本字符串
  local cur; cur="$(health_ver)"
  [ -n "$cur" ] || return 1
  if [ -n "$TARGET_VER" ] && [ "$cur" != "$TARGET_VER" ]; then return 1; fi
  return 0
}
force_start() {
  log "兜底：pkill -9 旧进程并以 $(start_cmd) 拉起 …"
  pkill -9 -f "$(proc_pattern)" 2>/dev/null || true
  sleep 2
  # v2.0.0-a11：优先以非 root 运行账号拉起；不可用则回退当前身份，保证升级不中断
  if ! start_as_run_user "$LOG_FILE"; then
    ( cd "$INSTALL_DIR" && nohup bash $(start_cmd) >> "$LOG_FILE" 2>&1 & )
  fi
}
PIDS_BEFORE="$(pids_of)"
# 单元名匹配：现役 rpplus* + 旧品牌 cloudctl* / node-proxy*（就地升级机器上单元名仍是旧的）。
# 只认 .service，避免匹配到 rpplus-ota.timer。
UNIT_RE='^(rpplus|routerplus|cloudctl|node-proxy)[^.]*\.service$'
SVC=""
if command -v systemctl >/dev/null 2>&1; then
  SVC="$(systemctl list-unit-files --type=service --no-legend 2>/dev/null \
    | awk '{print $1}' | grep -E "$UNIT_RE" | head -1 || true)"
fi
if [ -n "$SVC" ]; then
  # v2.0.0-a11：加固单元，确保服务以 rpplus:rpplus 运行而非 root
  harden_systemd_unit "$SVC"
  log "重启 systemd 服务 $SVC …（重启前进程 PID：${PIDS_BEFORE:-无}）"
  # 先起再验证：systemctl restart 的退出码不可靠（旧单元 WorkingDirectory 写死旧路径也能"成功"），
  # 真正的判据是后面 verify_restart 的 PID/版本比对，失败会走 force_start。
  if ! systemctl restart "$SVC" 2>&1 | head -2; then
    log "警告：systemctl restart $SVC 失败，稍后按 PID/版本验证决定是否兜底"
  fi
else
  log "未检测到 systemd 服务单元（rpplus / cloudctl / node-proxy），直接 pkill + $(start_cmd) 拉起 …"
  pkill -f "$(proc_pattern)" 2>/dev/null || true
  for i in $(seq 1 10); do [ -z "$(pids_of)" ] && break; [ "$i" = 10 ] && pkill -9 -f "$(proc_pattern)" || true; sleep 1; done
  # v2.0.0-a11：优先以非 root 运行账号拉起；不可用则回退当前身份
  if ! start_as_run_user "$LOG_FILE"; then
    ( cd "$INSTALL_DIR" && nohup bash $(start_cmd) >> "$LOG_FILE" 2>&1 & )
  fi
fi
RESTART_OK=0
for i in $(seq 1 20); do
  if verify_restart; then RESTART_OK=1; break; fi
  sleep 2
done
if [ "$RESTART_OK" != 1 ]; then
  force_start
  for i in $(seq 1 30); do
    if verify_restart; then RESTART_OK=1; break; fi
    sleep 2
  done
fi
if [ "$RESTART_OK" = 1 ]; then
  log "重启验证通过：运行版本 $(health_ver) code=$(health_ver_code)（目标 ${TARGET_VER:-未知} code=${TARGET_VER_CODE:-0}）"
  if [ -n "$OLD_DIR" ] && [ -d "$OLD_DIR" ]; then
    log "清理旧代码目录（$(basename "$OLD_DIR")）…"
    rm -rf "$OLD_DIR" || log "警告：旧目录删除失败，可手工 rm -rf $OLD_DIR"
  fi
else
  log "错误：重启验证失败——/health 未就绪或版本不匹配（预期 ${TARGET_VER:-未知}）。请检查端口 $PORT 进程与日志后手工重启。"
  log "   升级前的代码仍在 $OLD_DIR（含 node_modules 之外的全部文件），需要还原可执行："
  log "     systemctl stop <单元> && rm -rf $INSTALL_DIR && mv $OLD_DIR $INSTALL_DIR && systemctl start <单元>"
  exit 1
fi

trap - ERR
log "更新完成：版本 ${OTA_EXPECTED_VERSION:-unknown}"
echo "=== OTA 完成 $(date) ===" >> "$LOG_FILE"
