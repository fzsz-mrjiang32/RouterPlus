#!/usr/bin/env bash
# =============================================================================
# .env 抢救 / 重建（升级后 .env 不见了时用）
#
# 为什么需要它：OTA 升级是「mv 整个目录 → 解压新包 → 把 .env / 数据库 mv 回来」，
# 一旦某一步把 .env 弄丢，服务就起不来——没有 DATABASE_URL 找不到库，
# 没有 ADMIN_PASSWORD 首次建库直接抛错，控制台密码也跟着没了。
#
# 原则：**先找回，再重造**。
#   1. 原文件还在 → 什么都不做（除非 --force）
#   2. 从快照/备份里找回来（硬链接快照 .ota-backup/snapshot-*、迁移前备份的
#      env-*.bak、失败时保留的 <目录>.ota-old-*、deploy.sh 的 /tmp/rpplus-backup/.env.*）
#      —— 找回的是原文件，ADMIN_PASSWORD / JWT_SECRET / HTTP_PORT 全都在
#   3. 实在找不到 → 按现有数据库与端口生成一份新的（随机 JWT_SECRET，密码打印出来）
#
# 用法：
#   sudo bash repair-env.sh                     # 自动探测安装目录
#   sudo bash repair-env.sh --dir /opt/cloudctl-lab
#   sudo bash repair-env.sh --force             # 已存在也重写（先备份）
#   sudo bash repair-env.sh --restart           # 写完后重启服务
#   ADMIN_PASSWORD='你的密码' bash repair-env.sh  # 显式指定控制台密码（优先级最高）
#
# 说明：ADMIN_PASSWORD 只在**首次建库**时生效（写成 bcrypt 哈希存进库）。库还在的话
# 密码以库里为准，改 .env 不会改密码——所以「.env 丢了但库还在」通常还能用旧密码登录。
# =============================================================================
set -euo pipefail

log() { printf '[repair-env] %s\n' "$*"; }
die() { log "错误：$*"; exit 1; }

DIR=""
FORCE=0
RESTART=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --dir=*) DIR="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    --restart) RESTART=1; shift ;;
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
done

SELF_DIR="$(cd "$(dirname "$0")" && pwd)"

# 复用 DATABASE_URL 解析（.env / systemd 单元 / 目录里实际的 .db）
if [ -f "$SELF_DIR/lib/env.sh" ]; then
  # shellcheck source=scripts/lib/env.sh
  . "$SELF_DIR/lib/env.sh"
else
  # 单独下载本脚本执行时（没有 lib），用最小实现兜底
  rp_env_get() {
    [ -f "$1" ] || return 0
    tr -d '\r' < "$1" | sed '1s/^\xEF\xBB\xBF//' \
      | sed -n "s/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\?$2[[:space:]]*=[[:space:]]*//p" \
      | tail -1 | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
  }
  rp_env_has() {
    [ -f "$1" ] || return 1
    tr -d '\r' < "$1" | sed '1s/^\xEF\xBB\xBF//' | grep -qE "^[[:space:]]*(export[[:space:]][[:space:]]*)?$2[[:space:]]*="
  }
  rp_db_from_file() {
    local dir="$1" f cand=""
    for f in "$dir/packages/server/prisma/data/rpplus.db" "$dir/packages/server/prisma/data/cloudctl.db" \
             "$dir/packages/server/prisma/data/node-proxy.db" "$dir/rpplus.db" "$dir/cloudctl.db"; do
      [ -f "$f" ] && { cand="$f"; break; }
    done
    [ -n "$cand" ] || cand="$(ls -1t "$dir"/packages/server/prisma/data/*.db "$dir"/*.db 2>/dev/null | head -1 || true)"
    [ -n "$cand" ] || return 0
    case "$cand" in
      "$dir"/packages/server/prisma/data/*) printf 'file:./data/%s' "$(basename "$cand")" ;;
      *) printf 'file:%s' "$cand" ;;
    esac
  }
  rp_units_for() {
    local dir="$1" d
    for d in ${RP_UNIT_DIRS:-/etc/systemd/system /lib/systemd/system /usr/lib/systemd/system}; do
      [ -d "$d" ] || continue
      grep -lsE "^[[:space:]]*WorkingDirectory=[\"']?${dir}/?[\"']?[[:space:]]*$" "$d"/*.service 2>/dev/null || true
    done | sort -u
  }
fi

rand_alnum() { LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c "$1" || true; }
rand_hex() { od -An -tx1 -N "$1" /dev/urandom | tr -d ' \n'; }

# 端口：systemd 单元里写死的优先（EnvironmentFile= 或 Environment=）
detect_port() {
  local unit ef p
  while IFS= read -r unit; do
    [ -n "$unit" ] || continue
    ef="$(sed -n 's/^[[:space:]]*EnvironmentFile=-*[[:space:]]*\(.*\)$/\1/p' "$unit" | head -1)"
    if [ -n "$ef" ]; then
      [ -f "$ef" ] || ef="$DIR/$(basename "$ef")"
      p="$(rp_env_get "$ef" HTTP_PORT)"
      [ -n "$p" ] && { printf '%s' "$p"; return 0; }
    fi
    p="$(sed -n 's/^[[:space:]]*Environment=.*HTTP_PORT=\([0-9][0-9]*\).*/\1/p' "$unit" | tail -1)"
    [ -n "$p" ] && { printf '%s' "$p"; return 0; }
  done < <(rp_units_for "$DIR" 2>/dev/null || true)
  return 1
}

# ---- 1. 定位安装目录（与 deploy.sh 同一份探测清单）----
if [ -z "$DIR" ]; then
  for c in "${ROUTERPLUS_DIR:-}" /opt/routerplus /opt/rpplus /opt/cloudctl-lab /opt/node-proxy-mitm \
           /root/cloudctl-lab /root/node-proxy-mitm /root/RouterPlus "$HOME/RouterPlus" /srv/rpplus; do
    [ -n "$c" ] || continue
    if [ -f "$c/package.json" ] || [ -f "$c/.env" ] || [ -x "$c/rust/target/release/rp-bootstrap" ]; then
      DIR="$c"; break
    fi
  done
fi
[ -n "$DIR" ] || die "找不到安装目录，请用 --dir /opt/xxx 指定"
[ -d "$DIR" ] || die "目录不存在：$DIR"
DIR="$(cd "$DIR" && pwd)"
ENV_FILE="$DIR/.env"
log "安装目录：$DIR"

# ---- 2. 已经存在就不动（除非 --force）----
if [ -s "$ENV_FILE" ] && [ "$FORCE" = 0 ]; then
  log "✅ .env 已存在（$(wc -c < "$ENV_FILE" | tr -d ' ') 字节），不覆盖。确实要重写请加 --force"
  exit 0
fi
if [ -s "$ENV_FILE" ]; then
  BAK="$ENV_FILE.before-repair-$(date +%s)"
  cp -a "$ENV_FILE" "$BAK"
  log "--force：已备份现有 .env 到 $BAK"
fi

# ---- 3. 先找回原文件 ----
find_source() {
  local c
  # 3a. 升级时的硬链接快照（cp -al，原样保留 .env）
  c="$(ls -1dt "$DIR"/.ota-backup/snapshot-*/.env 2>/dev/null | head -1 || true)"
  [ -n "$c" ] && { printf '%s' "$c"; return 0; }
  # 3b. 迁移前备份的 env-*.bak
  c="$(ls -1t "$DIR"/.ota-backup/env-*.bak 2>/dev/null | head -1 || true)"
  [ -n "$c" ] && { printf '%s' "$c"; return 0; }
  # 3c. 升级失败时保留的旧目录 <name>.ota-old-*
  c="$(ls -1dt "$(dirname "$DIR")/$(basename "$DIR").ota-old-"*/.env 2>/dev/null | head -1 || true)"
  [ -n "$c" ] && { printf '%s' "$c"; return 0; }
  # 3d. deploy.sh 升级前备份（重启后 /tmp 可能已清，有就用）
  #     RP_BACKUP_DIR 可覆盖：测试里必须指到自己的临时目录，否则会捞到别的
  #     安装（或别的测试）留在 /tmp/rpplus-backup 的 .env
  c="$(ls -1t "${RP_BACKUP_DIR:-/tmp/rpplus-backup}"/.env.* 2>/dev/null | head -1 || true)"
  [ -n "$c" ] && { printf '%s' "$c"; return 0; }
  # 3e. 目录里其它 .env 变体（手工备份常见命名）
  c="$(find "$DIR" -maxdepth 3 -type f \( -name '.env.*' -o -name '*.env.bak' \) \
        ! -name '*.example' 2>/dev/null | head -1 || true)"
  [ -n "$c" ] && { printf '%s' "$c"; return 0; }
  return 1
}

SRC="$(find_source || true)"
if [ -n "$SRC" ]; then
  cp -a "$SRC" "$ENV_FILE"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  log "✅ 已从备份找回 .env：$SRC"
else
  log "未找到任何 .env 备份，按现有库与端口生成一份新的 …"
  EXAMPLE=""
  [ -f "$DIR/.env.example" ] && EXAMPLE="$DIR/.env.example"
  [ -z "$EXAMPLE" ] && [ -f "$SELF_DIR/../.env.example" ] && EXAMPLE="$SELF_DIR/../.env.example"
  if [ -n "$EXAMPLE" ]; then
    cp -a "$EXAMPLE" "$ENV_FILE"
    log "以 $EXAMPLE 为模板生成"
  else
    printf 'UPSTREAM_BASE="https://s.boeyu.com"\nHTTP_PORT="80"\nBODY_LIMIT="2mb"\nHMAC_ENFORCE="1"\n' > "$ENV_FILE"
    log "没有 .env.example，写入最小配置"
  fi
  PORT_GUESS="$(detect_port || true)"
  if [ -n "${PORT_GUESS:-}" ]; then
    sed -i "s|^[[:space:]]*HTTP_PORT=.*|HTTP_PORT=\"$PORT_GUESS\"|" "$ENV_FILE"
    log "端口沿用 systemd 单元里的 $PORT_GUESS"
  else
    log "⚠️ 没找到端口线索，HTTP_PORT 用模板默认值——请核对 .env 里的 HTTP_PORT"
  fi
fi

# ---- 4. 数据库地址 ----
# 找回的原文件：有就完全不动，缺了才补
# 新生成的：模板里的默认库名要换成这台机器实际在用的库（所以先看 .db，再动模板）
if [ -n "$SRC" ]; then
  DB_URL="$(rp_env_get "$ENV_FILE" DATABASE_URL)"
  [ -n "$DB_URL" ] || DB_URL="$(rp_db_from_file "$DIR")"
else
  DB_URL="$(rp_db_from_file "$DIR")"
fi
[ -n "$DB_URL" ] || DB_URL="file:./data/rpplus.db"
if rp_env_has "$ENV_FILE" DATABASE_URL; then
  sed -i "s|^[[:space:]]*DATABASE_URL=.*|DATABASE_URL=\"$DB_URL\"|" "$ENV_FILE"
else
  printf 'DATABASE_URL="%s"\n' "$DB_URL" >> "$ENV_FILE"
fi
log "DATABASE_URL=$DB_URL"

# ---- 5. 密钥与密码：显式环境变量 > 原文件里的值 > 随机生成 ----
set_env_kv() { # <KEY> <VALUE>
  local k="$1" v="$2"
  if rp_env_has "$ENV_FILE" "$k"; then
    sed -i "s|^[[:space:]]*$k=.*|$k=\"$v\"|" "$ENV_FILE"
  else
    printf '%s="%s"\n' "$k" "$v" >> "$ENV_FILE"
  fi
}

JWT_NOW="$(rp_env_get "$ENV_FILE" JWT_SECRET)"
if [ -n "${JWT_SECRET:-}" ]; then
  set_env_kv JWT_SECRET "$JWT_SECRET"
  log "已按 JWT_SECRET 环境变量写入"
elif [ -z "$JWT_NOW" ] || [ "$JWT_NOW" = "please-generate-a-32-byte-random-secret" ]; then
  set_env_kv JWT_SECRET "$(rand_hex 32)"
  log "已生成新的 JWT_SECRET（64 位十六进制；旧会话失效，需要重新登录）"
fi

PWD_NOW="$(rp_env_get "$ENV_FILE" ADMIN_PASSWORD)"
if [ -n "${ADMIN_PASSWORD:-}" ]; then
  set_env_kv ADMIN_PASSWORD "$ADMIN_PASSWORD"
  log "已按 ADMIN_PASSWORD 环境变量写入"
elif [ -z "$PWD_NOW" ] || [ "$PWD_NOW" = "change-me-please" ]; then
  PWD_NOW="$(rand_alnum 16)"
  set_env_kv ADMIN_PASSWORD "$PWD_NOW"
  log "已生成 ADMIN_PASSWORD=$PWD_NOW（仅首次建库生效；库已存在则密码以库为准）"
fi

chmod 600 "$ENV_FILE" 2>/dev/null || true

# ---- 6. 自检 ----
log "--- 关键项 ---"
for k in DATABASE_URL HTTP_PORT JWT_SECRET ADMIN_PASSWORD; do
  v="$(rp_env_get "$ENV_FILE" "$k")"
  case "$k" in
    JWT_SECRET|ADMIN_PASSWORD) [ -n "$v" ] && v="（已设置，${#v} 字符）" ;;
  esac
  printf '  %-15s %s\n' "$k" "$v"
done
DB_PATH="$(rp_env_get "$ENV_FILE" DATABASE_URL)"; DB_PATH="${DB_PATH#file:}"
case "$DB_PATH" in
  /*) : ;;
  *) DB_PATH="$DIR/packages/server/prisma/${DB_PATH#./}" ;;
esac
if [ -f "$DB_PATH" ]; then
  log "库文件存在：$DB_PATH（$(du -h "$DB_PATH" | cut -f1)）"
else
  log "⚠️ 库文件不存在：$DB_PATH —— 启动会新建空库，请确认是不是换过库名"
fi

# ---- 7. 重启（可选）----
if [ "$RESTART" = 1 ]; then
  UNIT="$(rp_units_for "$DIR" 2>/dev/null | head -1 || true)"
  if [ -n "$UNIT" ]; then
    log "重启 $(basename "$UNIT") …"
    systemctl restart "$(basename "$UNIT")"
    sleep 2
    if systemctl is-active "$(basename "$UNIT")" >/dev/null 2>&1; then
      log "✅ 服务已启动"
    else
      log "⚠️ 服务未起来，看日志：journalctl -u $(basename "$UNIT") -n 50"
    fi
  else
    log "没找到对应 systemd 单元，请手工启动：cd $DIR && bash scripts/start.sh"
  fi
else
  log "下一步：cd $DIR && bash scripts/start.sh（或 systemctl restart <单元名>）"
fi
