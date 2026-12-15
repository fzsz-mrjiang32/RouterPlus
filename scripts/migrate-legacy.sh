#!/usr/bin/env bash
# =============================================================================
# 旧品牌安装目录迁移：cloudctl-lab / node-proxy-mitm → routerplus
#
# 只做「搬家 + 改 systemd 单元 + 修 .env」，**不下载任何东西**、不碰数据库内容。
# 所以它可以在 deploy.sh 因网络问题跑不起来时先用，也可以反复执行（幂等：目标已存在就退出）。
#
# 用法：
#   sudo bash scripts/migrate-legacy.sh                 # 自动探测旧目录 → /opt/routerplus
#   sudo bash scripts/migrate-legacy.sh --dry-run       # 只打印将要做什么
#   sudo ROUTERPLUS_MIGRATE_TO=/opt/rpplus bash scripts/migrate-legacy.sh
#   sudo ROUTERPLUS_LEGACY_DIR=/root/cloudctl-lab bash scripts/migrate-legacy.sh
#
# 为什么需要它：
#   deploy.sh 的默认策略是「就地升级」（新代码装回旧目录），这样最安全、零风险；
#   但目录名会一直是 /opt/cloudctl-lab，systemd 单元也叫 cloudctl-lab.service，
#   日志、文档、排障话术全都对不上新品牌。想彻底换名就跑这个脚本。
#
# 迁移后的状态：
#   代码/数据  /opt/cloudctl-lab → /opt/routerplus（整目录 mv，同分区瞬时）
#   数据库     文件名不变（cloudctl.db 仍是 cloudctl.db），只改 .env 里的绝对路径
#   systemd    cloudctl-lab.service → rpplus.service（路径改写，旧单元 disable）
#   .env       修绝对路径、补缺失键、注释已废弃的验签键
# =============================================================================
set -euo pipefail

log() { echo "[migrate $(date '+%m-%d %H:%M:%S')] $*"; }
die() { log "错误：$*"; exit 1; }

DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

[ "$(id -u)" = "0" ] || die "需要 root（要写 /etc/systemd/system 与 /opt）"

# ---- 1. 探测源目录与目标目录 ----
OLD=""
if [ -n "${ROUTERPLUS_LEGACY_DIR:-}" ]; then
  OLD="$ROUTERPLUS_LEGACY_DIR"
else
  for c in /opt/cloudctl-lab /opt/node-proxy-mitm /root/cloudctl-lab /root/node-proxy-mitm; do
    if [ -d "$c" ] && { [ -f "$c/package.json" ] || [ -f "$c/.env" ]; }; then OLD="$c"; break; fi
  done
fi
[ -n "$OLD" ] || die "没找到旧品牌安装目录（找过 /opt/cloudctl-lab、/opt/node-proxy-mitm、/root/*）。
  可用 ROUTERPLUS_LEGACY_DIR=<路径> 指定。"
[ -d "$OLD" ] || die "指定的旧目录不存在：$OLD"

NEW="${ROUTERPLUS_MIGRATE_TO:-/opt/routerplus}"
case "$NEW" in /*) ;; *) die "目标目录必须是绝对路径：$NEW" ;; esac
[ "$OLD" = "$NEW" ] && { log "源与目标是同一个目录（$OLD），无需迁移"; exit 0; }

if [ -d "$NEW" ] && [ -n "$(ls -A "$NEW" 2>/dev/null)" ]; then
  die "目标目录已存在且非空：$NEW
  如果它已经是现役安装，说明迁移做过了；要重来请先自行清理或换 ROUTERPLUS_MIGRATE_TO。"
fi

log "源目录：$OLD"
log "目标目录：$NEW"
if [ "$DRY_RUN" = "1" ]; then
  log "--dry-run：只打印计划，不做任何改动"
fi

# ---- 2. 定位 systemd 单元（旧品牌白名单，排除 .timer 等）----
UNIT_RE='^(cloudctl|node-proxy)[^.]*\.service$'
OLD_UNIT=""
OLD_UNIT_PATH=""
if command -v systemctl >/dev/null 2>&1; then
  OLD_UNIT="$(systemctl list-unit-files --type=service --no-legend 2>/dev/null \
    | awk '{print $1}' | grep -E "$UNIT_RE" | head -1 || true)"
  if [ -n "$OLD_UNIT" ]; then
    for d in /etc/systemd/system /lib/systemd/system /usr/lib/systemd/system; do
      [ -f "$d/$OLD_UNIT" ] && { OLD_UNIT_PATH="$d/$OLD_UNIT"; break; }
    done
  fi
fi
NEW_UNIT="rpplus.service"
if [ -f "/etc/systemd/system/$NEW_UNIT" ] && [ "$OLD_UNIT" != "$NEW_UNIT" ]; then
  NEW_UNIT="routerplus.service"
fi

log "旧服务单元：${OLD_UNIT:-（无，将用 pkill + start.sh 拉起）}"
log "新服务单元：$NEW_UNIT"

# ---- 3. 停服务 ----
if [ "$DRY_RUN" = "0" ]; then
  if [ -n "$OLD_UNIT" ]; then
    log "停止 $OLD_UNIT …"
    systemctl stop "$OLD_UNIT" || log "警告：停止 $OLD_UNIT 失败，继续（进程可能已不在）"
  else
    pkill -f "dist/main.js" 2>/dev/null || true
    sleep 2
  fi
fi

# ---- 4. 备份 .env（只备份 .env：数据库随目录整体 mv，不需要复制一份几十上百 MB）----
TS="$(date +%s)"
BK="/tmp/rpplus-migrate-$TS"
if [ "$DRY_RUN" = "0" ]; then
  mkdir -p "$BK"
  [ -f "$OLD/.env" ] && cp -a "$OLD/.env" "$BK/.env"
  log "已备份 .env 到 $BK/"
fi

# 回滚：把目录搬回去、单元换回旧的、再拉起
ROLLED_BACK=0
rollback() {
  [ "$ROLLED_BACK" = "1" ] && return 0
  ROLLED_BACK=1
  log "迁移失败，开始回滚 …"
  if [ -n "$NEW_UNIT" ] && command -v systemctl >/dev/null 2>&1; then
    systemctl stop "$NEW_UNIT" 2>/dev/null || true
    systemctl disable "$NEW_UNIT" 2>/dev/null || true
    rm -f "/etc/systemd/system/$NEW_UNIT" 2>/dev/null || true
    systemctl daemon-reload 2>/dev/null || true
  fi
  if [ -d "$NEW" ] && [ ! -d "$OLD" ]; then
    mv "$NEW" "$OLD" 2>/dev/null || cp -a "$NEW" "$OLD"
    log "目录已搬回 $OLD"
  fi
  [ -f "$BK/.env" ] && cp -a "$BK/.env" "$OLD/.env" 2>/dev/null || true
  if [ -n "$OLD_UNIT" ]; then
    systemctl enable --now "$OLD_UNIT" 2>/dev/null || true
  fi
  log "回滚完成。数据在 $OLD（.env 备份：$BK/.env）"
  exit 1
}

if [ "$DRY_RUN" = "1" ]; then
  log "将执行：mv $OLD $NEW"
  log "将执行：改写 .env 中的绝对路径、补缺失键、注释废弃验签键"
  [ -n "$OLD_UNIT" ] && log "将执行：生成 /etc/systemd/system/$NEW_UNIT（路径 $OLD → $NEW），disable 旧单元"
  log "将执行：systemctl enable --now $NEW_UNIT（或 pkill + start.sh）"
  log "将执行：健康检查 /health，失败自动回滚"
  exit 0
fi

trap rollback ERR

# ---- 5. 搬家 ----
log "移动目录（同分区为瞬时 rename）…"
mkdir -p "$(dirname "$NEW")"
mv "$OLD" "$NEW"
log "已就位：$NEW"

# ---- 6. 修 .env ----
# 5a. 绝对路径（指向旧目录的）一律改到新目录；相对路径（file:./data/x.db）不用动
if [ -f "$NEW/.env" ]; then
  if grep -q "$OLD" "$NEW/.env" 2>/dev/null; then
    sed -i "s|$OLD|$NEW|g" "$NEW/.env"
    log ".env 中的绝对路径已从 $OLD 改到 $NEW"
  fi

  env_has() { grep -qE "^[[:space:]]*$1=" "$NEW/.env" 2>/dev/null; }

  # 5b. 注释已废弃的验签键（值保留在注释里，回滚旧版本时能手工恢复）
  for k in OTA_ENFORCE_SIGNATURE OTA_SIGN_PUBKEY; do
    if env_has "$k"; then
      sed -i "s|^[[:space:]]*$k=|# [v1.0.1 已废弃：验签改为权威源+sha256] $k=|" "$NEW/.env"
      log "已注释废弃配置项 $k"
    fi
  done

  # 5c. 补缺失键（不覆盖已有值；弱口令三项与废弃键跳过）
  if [ -f "$NEW/.env.example" ]; then
    ADDED=0
    while IFS= read -r line; do
      k="${line%%=*}"
      case "$k" in
        DATABASE_URL|ADMIN_PASSWORD|JWT_SECRET|OTA_ENFORCE_SIGNATURE|OTA_SIGN_PUBKEY) continue ;;
      esac
      if ! env_has "$k"; then
        printf '%s\n' "$line" >> "$NEW/.env"
        ADDED=$((ADDED + 1))
      fi
    done < <(grep -E '^[A-Z][A-Z0-9_]*=' "$NEW/.env.example" 2>/dev/null || true)
    [ "$ADDED" -gt 0 ] && log "已从 .env.example 补齐 $ADDED 个缺失配置项"
  fi
fi

# ---- 7. 迁移 systemd 单元 ----
if [ -n "$OLD_UNIT" ] && [ -n "$OLD_UNIT_PATH" ]; then
  log "生成新单元 /etc/systemd/system/$NEW_UNIT …"
  {
    echo "# 由 scripts/migrate-legacy.sh 从 $OLD_UNIT 迁移生成（$(date '+%Y-%m-%d %H:%M:%S')）"
    sed -E "s|$OLD|$NEW|g; s|^Description=.*|Description=RouterPlus++ (RP++)|; s|^ExecStart=.*|ExecStart=/bin/bash $NEW/scripts/start.sh|" "$OLD_UNIT_PATH"
  } > "/etc/systemd/system/$NEW_UNIT"
  chmod 644 "/etc/systemd/system/$NEW_UNIT"

  systemctl daemon-reload
  systemctl disable "$OLD_UNIT" 2>/dev/null || true
  systemctl enable "$NEW_UNIT"
  log "已 disable $OLD_UNIT，enable $NEW_UNIT（旧单元文件保留在 $OLD_UNIT_PATH，确认无问题后可手工删除）"
elif [ -n "$OLD_UNIT" ]; then
  log "⚠️ 找到单元 $OLD_UNIT 但没找到单元文件，跳过单元迁移（将用 start.sh 拉起）"
fi

# ---- 8. 启动 + 健康检查 ----
PORT="$(grep -vE '^\s*#' "$NEW/.env" 2>/dev/null \
  | grep -oE '^HTTP_PORT=["'"'"']?[0-9]+' | grep -oE '[0-9]+' | tail -1 || true)"
PORT="${PORT:-8080}"

if [ -n "$OLD_UNIT" ] && [ -n "$OLD_UNIT_PATH" ]; then
  log "启动 $NEW_UNIT …"
  systemctl restart "$NEW_UNIT"
  # 单元起不来时 systemctl 不一定非零退出（Restart=always 会一直重启），
  # 直接看状态，别等到健康检查 50 秒超时才回滚
  sleep 3
  if ! systemctl is-active --quiet "$NEW_UNIT"; then
    log "服务未处于 active 状态（systemctl status $NEW_UNIT 查看详情）"
    rollback
  fi
else
  LOG_FILE="$NEW/.ota-migrate.log"
  log "用 start.sh 拉起（日志 $LOG_FILE）…"
  ( cd "$NEW" && nohup bash scripts/start.sh --skip-migrate >> "$LOG_FILE" 2>&1 & )
  disown 2>/dev/null || true
  # 进程立刻退出（缺依赖 / 端口占用 / 迁移失败）时快速失败，不要干等健康检查
  sleep 3
  if ! pgrep -f "rp-bootstrap|dist/main.js" >/dev/null 2>&1; then
    log "进程未存活，最后 15 行日志："
    tail -15 "$LOG_FILE" 2>/dev/null || true
    rollback
  fi
fi

log "等待服务就绪（端口 $PORT）…"
OK=0
for i in $(seq 1 25); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then OK=1; break; fi
  sleep 2
done
[ "$OK" = "1" ] || { log "健康检查超时（端口 $PORT）"; rollback; }

VER="$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null \
  | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).version||'未知')}catch{console.log('未知')}})" 2>/dev/null || echo 未知)"

trap - ERR
log "✅ 迁移完成：$OLD → $NEW（运行版本 $VER，端口 $PORT）"
log "   数据与 .env 原样跟随，数据库文件名未改（库文件本身没被复制或改名）。"
if [ -n "$OLD_UNIT" ] && [ -n "$OLD_UNIT_PATH" ]; then
  log "   旧单元 $OLD_UNIT 已停用；确认新单元正常后可删：rm -f $OLD_UNIT_PATH"
else
  log "   没有旧 systemd 单元需要处理；如后续想开机自启，可自行写 rpplus.service。"
fi
exit 0
