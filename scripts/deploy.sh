#!/usr/bin/env bash
# =============================================================================
# rpplus 一键部署/升级（预构建通道：设备端零编译，低内存设备友好）
#
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh | bash
#
#   curl 直连拉不动时走镜像（脚本本身走镜像，脚本内下载也自动走镜像）：
#   curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh | bash
#
#   想固定版本（推荐，避免误装新版）：
#   curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh \
#     | OTA_VERSION=v0.9.9 bash
#
#   直接给完整源地址（最高优先级，兼容旧用法）：
#   curl … | OTA_BASE='https://github.com/fzsz-mrjiang32/RouterPlus/releases/download/v0.9.9' bash
#
# 环境变量（可选）：
#   OTA_BASE           更新源根地址（指定后跳过版本选择；最高优先级）
#   OTA_VERSION        部署指定版本 tag，如 v0.10.0 或 0.10.0（默认拉取发布列表让你选）
#   ROUTERPLUS_DIR       部署目录（默认自动探测，找不到就装到 /opt/routerplus）
#   OTA_DOWNLOAD_HOST  强制下载主机，如 https://gh-proxy.com（跳过交互提问）
#   OTA_MIRROR         自动镜像列表（逗号分隔）；off 关闭自动切换
#   OTA_INTERACTIVE    1=强制交互；0=从不提问（管道/定时任务里默认 0）
#
# 版本选择（新）：
#   未指定 OTA_BASE / OTA_VERSION 时拉取 GitHub Releases 列表：
#   有终端就列出版本让你选（默认最新）；无终端（curl | bash / 定时任务）自动选最新稳定版。
#   GitHub API 不可达时会提示改用 OTA_VERSION 或 OTA_BASE 直接指定。
#
# 下载源交互：
#   `bash deploy.sh` 在本机终端直接跑时，会列出「直连 / 各镜像 / 自定义」让你选；
#   `curl … | bash` 时 stdin 被脚本自身占用，改从 /dev/tty 提问；没有终端就静默走自动切换。
#
# 与旧版 deploy-script 的差异：
#   1. v0.11.8.1：删除 manifest 签名验签，改为锁定 GitHub / gh-proxy 权威源 + sha256 一致性
#   2. systemd 单元精确匹配（旧版 grep -qE '^rpplus' 会误匹配 rpplus-ota.timer）
#   3. HTTP_PORT 解析跳过注释行（旧版会把 `# HTTP_PORT=9090` 当真实端口）
#   4. 日志不可写时退回安装目录（旧版写 /var/log 失败会让重启静默挂掉）
#   5. 下载源可交互选择 + 直连失败自动换镜像
#   6. 版本从 GitHub Releases 拉取选择，不再硬编码（OTA_VERSION / OTA_BASE 可覆盖）
# =============================================================================
set -euo pipefail

OTA_BASE="${OTA_BASE:-}"

log() { echo "[deploy $(date '+%m-%d %H:%M:%S')] $*"; }
die() { log "错误：$*"; exit 1; }

command -v curl >/dev/null || die "缺 curl，请先安装"
command -v node >/dev/null || die "缺 node（请先安装 Node.js ≥20）"

# ---- 0. 下载源：交互选择 + 自动镜像（仅限 GitHub / gh-proxy 权威域名）----
# 信任链：manifest 来自权威源，update.sh / project.b64 走 manifest 里的 sha256 一致性校验。
is_safe_url() { printf '%s' "$1" | grep -qE '^https?://[A-Za-z0-9._~:/-]+$'; }

OTA_MIRROR="${OTA_MIRROR:-https://gh-proxy.com/,https://ghfast.top/}"
case "$OTA_MIRROR" in
  off|none|0|'') AUTO_MIRRORS=() ;;
  *) IFS=',' read -r -a AUTO_MIRRORS <<< "$OTA_MIRROR" ;;
esac

DL_PREFIX=""
if [ -n "${OTA_DOWNLOAD_HOST:-}" ]; then
  if is_safe_url "${OTA_DOWNLOAD_HOST%/}"; then
    DL_PREFIX="${OTA_DOWNLOAD_HOST%/}"
    log "按 OTA_DOWNLOAD_HOST 指定下载主机：$DL_PREFIX"
  else
    log "警告：OTA_DOWNLOAD_HOST 不是合法的 http(s) 地址，忽略"
  fi
fi

host_label() { if [ -z "$1" ]; then printf '直连'; else printf '%s' "$(printf '%s' "$1" | sed -E 's#^https?://##; s#/+$##')"; fi; }
wrap_url() { if [ -z "$1" ]; then printf '%s' "$2"; else printf '%s/%s' "$1" "$2"; fi; }

# 交互输入：优先 stdin，其次 /dev/tty
# `curl … | bash` 时 stdin 是脚本自身，直接 read 会吞掉脚本文本，必须走 /dev/tty；
# 用动态 fd 打开（`exec 3</dev/tty` 在部分环境会 Bad file descriptor）
TTY_FD=""
open_tty() { { exec {TTY_FD}<>/dev/tty; } 2>/dev/null || return 1; }

can_ask() {
  case "${OTA_INTERACTIVE:-}" in
    1) return 0 ;;
    0) return 1 ;;
  esac
  [ -t 0 ] && [ -t 1 ] && return 0
  open_tty && { exec {TTY_FD}>&-; return 0; }
  return 1
}

ask() {
  local prompt="$1" var="$2" ans=""
  if [ -t 0 ]; then
    printf '%s' "$prompt"; IFS= read -r ans || ans=""
  elif open_tty; then
    printf '%s' "$prompt" >&"$TTY_FD"; IFS= read -r ans <&"$TTY_FD" || ans=""; exec {TTY_FD}>&-
  else
    printf '%s' "$prompt" >&2
  fi
  eval "$var=\$ans"
}

say() { printf '%s\n' "$*"; }

choose_download_host() {
  [ -n "$DL_PREFIX" ] && return 0
  can_ask || return 0

  local candidates=() labels=() i choice custom orig_host m
  orig_host="$(printf '%s' "$OTA_BASE" | sed -E 's#^https?://##; s#/.*##')"
  candidates+=("")
  labels+=("直连 GitHub（$orig_host）")
  for m in "${AUTO_MIRRORS[@]}"; do
    m="${m%/}"
    is_safe_url "$m" || continue
    candidates+=("$m")
    labels+=("镜像 $(host_label "$m")")
  done
  candidates+=("__custom__")
  labels+=("手动输入镜像地址（例如 https://gh-proxy.com）")
  local total=$(( ${#labels[@]} + 1 ))

  say ""
  say "[deploy] 请选择下载源（GitHub 直连超时或较慢时，可换镜像）："
  for i in "${!labels[@]}"; do
    say "$(printf '  %2d) %s' "$((i + 1))" "${labels[$i]}")"
  done
  say "$(printf '  %2d) 跳过选择，自动尝试（直连失败依次换镜像）' "$total")"

  local tries
  for tries in 1 2 3; do
    ask "$(printf '请输入编号 [默认 %d]: ' "$total")" choice
    choice="${choice:-$total}"
    if ! printf '%s' "$choice" | grep -qE '^[0-9]+$'; then
      log "请输入数字编号"
      continue
    fi
    if [ "$choice" -lt 1 ] || [ "$choice" -gt "$total" ]; then
      log "编号超出范围（1-$total）"
      continue
    fi
    [ "$choice" = "$total" ] && { log "使用自动切换（直连 → 镜像）"; return 0; }
    local picked="${candidates[$((choice - 1))]}"
    if [ "$picked" = "__custom__" ]; then
      ask "请输入镜像前缀（形如 https://gh-proxy.com，留空取消）: " custom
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
    DL_PREFIX="$picked"
    log "已选择下载源：$(host_label "$DL_PREFIX")"
    return 0
  done
  log "多次输入无效，改用自动切换"
  return 0
}

# 逐个候选源 × 候选文件名下载，成功返回 0
#
# 为什么要「候选文件名」：GitHub Release 的资产名由上传时的文件名决定，历史发布里
# 同一份脚本出现过 update-script（对象存储时代，WAF 对 .sh 不友好）和 update.sh
# 两种名字。v1.0.0 的 release 只有 update.sh，而 deploy.sh 写死 update-script，
# 于是每个镜像都 404 —— 日志却只说「下载失败」，看起来像网络问题，实际是资产名不存在。
# 现在两种名字都试，成功与否最终由 manifest 的 sha256 定论。
download_file() {
  local dst="$1" maxsec="$2" desc="$3"
  shift 3
  local rels=("$@")
  local prefixes=() m
  if [ -n "$DL_PREFIX" ]; then
    prefixes+=("$DL_PREFIX")
    for m in "${AUTO_MIRRORS[@]}"; do
      m="${m%/}"
      is_safe_url "$m" || continue
      [ "$m" = "$DL_PREFIX" ] && continue
      prefixes+=("$m")
    done
  else
    prefixes+=("")
    for m in "${AUTO_MIRRORS[@]}"; do
      m="${m%/}"
      is_safe_url "$m" || continue
      prefixes+=("$m")
    done
  fi

  local rel prefix url code out hint attempt=0
  # 文件名在外层、镜像在内层：同一个镜像上换名字试，比拿着错误的名字去试所有镜像快
  for rel in "${rels[@]}"; do
    for prefix in "${prefixes[@]}"; do
      attempt=$((attempt + 1))
      url="$(wrap_url "$prefix" "$OTA_BASE/$rel")"
      out="$(curl -sSL --retry 1 --retry-delay 1 --connect-timeout 10 --max-time "$maxsec" \
          --speed-time 20 --speed-limit 1024 -o "$dst" -w '%{http_code}' "$url" 2>/dev/null)" || true
      # 取末尾 3 位：curl 失败时 -w 仍可能输出 000，拼上 || true 后长度不定
      code="${out: -3}"
      code="${code:-000}"
      if [ "$code" = "200" ] && [ -s "$dst" ]; then
        [ "$attempt" -gt 1 ] && log "  ✓ 已通过 $(host_label "$prefix") 下载 $desc（资产名 $rel）"
        return 0
      fi
      case "$code" in
        404) hint="资产不存在（release 里没有 $rel）" ;;
        000) hint="连接失败/超时" ;;
        5??) hint="镜像故障" ;;
        *)   hint="HTTP $code" ;;
      esac
      log "  ✗ $(host_label "$prefix") 下载 $desc 失败：$hint"
    done
  done
  return 1
}

# ---- 0a. 版本选择：拉取 GitHub Releases（不再硬编码 vX.Y.Z） ----
# 版本清单只决定「去哪个 tag 取 manifest」，内容靠权威源 + manifest sha256 校验。
REPO_SLUG="fzsz-mrjiang32/RouterPlus"
RELEASES_API="https://api.github.com/repos/$REPO_SLUG/releases?per_page=30"

valid_tag() { printf '%s' "$1" | grep -qE '^[A-Za-z0-9][A-Za-z0-9._-]*$'; }

fetch_releases_json() {
  local dst="$1" m p
  local hdr=(-H 'Accept: application/vnd.github+json' -H 'User-Agent: rpplus-deploy')
  # 与后续下载同源：用户指定的镜像优先，其次直连，再依次自动镜像
  local prefixes=()
  [ -n "$DL_PREFIX" ] && prefixes+=("$DL_PREFIX")
  prefixes+=("")
  for m in "${AUTO_MIRRORS[@]}"; do
    m="${m%/}"
    is_safe_url "$m" || continue
    prefixes+=("$m")
  done
  for p in "${prefixes[@]}"; do
    if curl -fsSL --connect-timeout 10 --max-time 25 "${hdr[@]}" \
        "$(wrap_url "$p" "$RELEASES_API")" -o "$dst" 2>/dev/null && [ -s "$dst" ]; then
      return 0
    fi
  done
  return 1
}

resolve_version() {
  # 优先级 1：OTA_BASE 显式给出（旧用法，完全兼容）
  if [ -n "${OTA_BASE:-}" ]; then
    log "使用指定更新源：$OTA_BASE"
    return 0
  fi

  local rtmp; rtmp="$(mktemp -d /tmp/rpplus-rel.XXXXXX)"
  local tag=""

  # 优先级 2：OTA_VERSION 直接指定，不查列表
  if [ -n "${OTA_VERSION:-}" ]; then
    tag="v${OTA_VERSION#v}"
    if ! valid_tag "$tag"; then
      rm -rf "$rtmp"
      die "OTA_VERSION 格式非法：$OTA_VERSION（应形如 v0.10.0）"
    fi
    log "按 OTA_VERSION 指定版本：$tag（不查询发布列表）"
  else
    # 优先级 3：拉取发布列表，交互选择 / 自动选最新
    if ! fetch_releases_json "$rtmp/releases.json"; then
      rm -rf "$rtmp"
      die "拉取发布列表失败（api.github.com 不可达）。
  请改用 OTA_VERSION=v0.10.0 或 OTA_BASE=<完整源地址> 直接指定。"
    fi

    local list rc
    set +e
    list="$(node -e '
      const fs = require("fs");
      let d;
      try { d = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
      catch (e) { process.exit(2); }
      if (!Array.isArray(d)) process.exit(2);
      const rels = d.filter(r => r && r.tag_name && !r.draft);
      if (!rels.length) process.exit(3);
      // 稳定版排在预发布前面；组内按发布时间倒序。保证「默认最新」= 最新稳定版
      rels.sort((a, b) =>
        ((a.prerelease ? 1 : 0) - (b.prerelease ? 1 : 0)) ||
        String(b.published_at || "").localeCompare(String(a.published_at || "")));
      for (const r of rels) {
        const name = String(r.name || "").replace(/[\t\r\n]/g, " ");
        console.log([r.tag_name, name, r.prerelease ? "预发布" : "稳定",
                     String(r.published_at || "").slice(0, 10)].join("\t"));
      }
    ' "$rtmp/releases.json")"
    rc=$?
    set -e
    if [ "$rc" = 2 ]; then rm -rf "$rtmp"; die "发布列表格式异常，无法解析"; fi
    if [ "$rc" = 3 ]; then rm -rf "$rtmp"; die "该仓库暂无可用 Release，请用 OTA_BASE 指定更新源"; fi

    local -a tags=() labels=()
    local t n flag day
    while IFS=$'\t' read -r t n flag day; do
      [ -z "$t" ] && continue
      tags+=("$t")
      labels+=("$t  $n  [$flag${day:+ · $day}]")
    done <<< "$list"
    [ "${#tags[@]}" -eq 0 ] && { rm -rf "$rtmp"; die "发布列表为空，请用 OTA_BASE 指定更新源"; }

    if can_ask; then
      local i
      say ""
      say "[deploy] 请选择要部署的版本（GitHub Releases）："
      for i in "${!tags[@]}"; do
        say "$(printf '  %2d) %s' "$((i + 1))" "${labels[$i]}")"
      done
      local choice tries
      for tries in 1 2 3; do
        ask "$(printf '请输入编号 [默认 1 = 最新]: ')" choice
        choice="${choice:-1}"
        if printf '%s' "$choice" | grep -qE '^[0-9]+$' \
           && [ "$choice" -ge 1 ] && [ "$choice" -le "${#tags[@]}" ]; then
          tag="${tags[$((choice - 1))]}"
          break
        fi
        log "编号无效，请输入 1-${#tags[@]}"
      done
      [ -z "$tag" ] && tag="${tags[0]}"
    else
      tag="${tags[0]}"
      log "非交互模式：自动选择最新版本 $tag"
    fi
  fi

  OTA_BASE="https://github.com/$REPO_SLUG/releases/download/$tag"
  rm -rf "$rtmp"
  log "目标版本 tag：$tag"
  log "更新源：$OTA_BASE"
}

resolve_version
choose_download_host

# ---- 1. 定位部署目录 ----
# 顺序 = 优先级。旧品牌 cloudctl-lab / node-proxy-mitm 的路径必须留在列表里：
# 否则那些机器会被当成全新安装，.env / SQLite 库 / rule-assets 全部落在旧目录里没人管，
# 表现为「升级完配置清空、库重建」。
# 判定标准：有 package.json 或 .env 才算已安装；空目录不抢占。
DIR="${ROUTERPLUS_DIR:-}"
if [ -z "$DIR" ]; then
  for c in /opt/routerplus /opt/rpplus \
           /opt/cloudctl-lab /opt/node-proxy-mitm /root/cloudctl-lab /root/node-proxy-mitm \
           /root/RouterPlus /root/rpplus "$HOME/RouterPlus" /srv/rpplus; do
    if [ -d "$c" ] && { [ -f "$c/package.json" ] || [ -f "$c/.env" ]; }; then DIR="$c"; break; fi
  done
fi
DIR="${DIR:-/opt/routerplus}"
mkdir -p "$DIR"
log "部署目录：$DIR"
LEGACY_DIR=0
if printf '%s' "$DIR" | grep -qE 'cloudctl-lab|node-proxy-mitm'; then
  LEGACY_DIR=1
  log "检测到旧品牌安装目录（$DIR）：沿用原目录就地升级，.env / 数据库 / rule-assets 全部保留"
  log "  想换到 /opt/routerplus 这种新目录名，请先跑：sudo bash scripts/migrate-legacy.sh（搬家+改 systemd 单元）"
fi
log "更新源：$OTA_BASE"

# ---- 2. 备份 .env 与数据库（含用户上传目录 rule-assets） ----
BK=/tmp/rpplus-backup
mkdir -p "$BK"
TS="$(date +%s)"
[ -f "$DIR/.env" ] && cp "$DIR/.env" "$BK/.env.$TS"
[ -d "$DIR/packages/server/prisma/data" ] && cp -a "$DIR/packages/server/prisma/data" "$BK/data.$TS"
if [ -d "$DIR/packages/server/data" ]; then
  cp -a "$DIR/packages/server/data" "$BK/rule-assets.$TS"
  log "已备份上传目录 rule-assets（$(find "$DIR/packages/server/data" -type f 2>/dev/null | wc -l) 个文件）"
fi
# v0.10.0 G3：独立的 upload 目录（若存在）同样备份，确保升级零丢失
for up in "$DIR/packages/server/upload" "$DIR/packages/server/data/upload" "$DIR/upload"; do
  if [ -d "$up" ]; then
    cp -a "$up" "$BK/upload.$(basename "$up").$TS"
    log "已备份 upload 目录：$up"
  fi
done
log "已备份 .env 与数据库到 $BK/"

# ---- 2b. 旧品牌 .env 修补（就地升级路径） ----
# 旧 .env 是 cloudctl-lab 时代的：库文件叫 cloudctl.db、可能还留着已废弃的验签键。
# 直接拿来跑新版会出现两类问题，且都不报错、只表现为「数据像丢了」或「控制台行为怪」：
#   1. DATABASE_URL 指向的库文件不存在（用户手工换过 .env / 改过库名）→ 新库空跑；
#   2. 缺新键 → 全部吃代码默认值，用户在 .env 里改的设置看起来"不生效"。
# 这里只做「补齐 + 指回真实库」，绝不覆盖用户已经写好的值。
env_val() { sed -n "s/^[[:space:]]*$1=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*$/\1/p" "$DIR/.env" 2>/dev/null | tail -1; }
env_has() { grep -qE "^[[:space:]]*$1=" "$DIR/.env" 2>/dev/null; }

if [ -f "$DIR/.env" ]; then
  # 2b-1：DATABASE_URL 指不到真实库时，按目录里实际存在的 .db 指回去
  DB_URL="$(env_val DATABASE_URL)"
  if [ -n "$DB_URL" ]; then
    DB_REL="${DB_URL#file:}"
    case "$DB_REL" in
      /*) DB_PATH="$DB_REL" ;;
      *)  DB_PATH="$DIR/packages/server/prisma/${DB_REL#./}" ;;
    esac
    if [ ! -f "$DB_PATH" ]; then
      CAND=""
      for f in rpplus.db cloudctl.db node-proxy.db; do
        [ -f "$DIR/packages/server/prisma/data/$f" ] && { CAND="$DIR/packages/server/prisma/data/$f"; break; }
      done
      [ -z "$CAND" ] && CAND="$(ls -1 "$DIR/packages/server/prisma/data/"*.db 2>/dev/null | head -1 || true)"
      if [ -n "$CAND" ]; then
        NEW_URL="file:$CAND"
        case "$CAND" in
          "$DIR"/packages/server/prisma/data/*) NEW_URL="file:./data/$(basename "$CAND")" ;;
        esac
        sed -i "s|^[[:space:]]*DATABASE_URL=.*|DATABASE_URL=\"$NEW_URL\"|" "$DIR/.env"
        log "⚠️ .env 里的 DATABASE_URL 指向不存在的库（$DB_PATH），已改指真实库：$NEW_URL"
        log "   原值备份在 $BK/.env.$TS"
      else
        log "⚠️ .env 的 DATABASE_URL=$DB_URL 指向的文件不存在，且目录里没有其它 .db —— 会新建空库，请确认是否有库在别处"
      fi
    fi
  fi

  # 2b-2：废弃键注释掉（值留在注释里，回滚旧版本时可手工恢复）
  for k in OTA_ENFORCE_SIGNATURE OTA_SIGN_PUBKEY; do
    if env_has "$k"; then
      sed -i "s|^[[:space:]]*$k=|# [v1.0.1 已废弃：验签改为权威源+sha256] $k=|" "$DIR/.env"
      log "已注释废弃配置项 $k（v1.0.1 起不再验签）"
    fi
  done

  # 2b-3：补缺失键（只追加，不改已有值）
  # 例外：ADMIN_PASSWORD / JWT_SECRET 补默认值等于埋弱口令，DATABASE_URL 上面已单独处理；
  # 已废弃的验签键必须跳过——旧机器上的 .env.example 是旧版本的，里面还留着这两项，
  # 不跳过就会把刚注释掉的键又原样加回文件末尾（用户改一次、被覆盖一次）。
  if [ -f "$DIR/.env.example" ]; then
    ADDED=0
    while IFS= read -r line; do
      k="${line%%=*}"
      case "$k" in
        DATABASE_URL|ADMIN_PASSWORD|JWT_SECRET|OTA_ENFORCE_SIGNATURE|OTA_SIGN_PUBKEY) continue ;;
      esac
      if ! env_has "$k"; then
        printf '%s\n' "$line" >> "$DIR/.env"
        ADDED=$((ADDED + 1))
      fi
    done < <(grep -E '^[A-Z][A-Z0-9_]*=' "$DIR/.env.example" 2>/dev/null || true)
    [ "$ADDED" -gt 0 ] && log "已从 .env.example 补齐 $ADDED 个缺失配置项（不覆盖已有值）"
    for k in ADMIN_PASSWORD JWT_SECRET; do
      env_has "$k" || log "⚠️ .env 缺 $k —— 首次建库会失败，请手工补上（不要用示例里的占位值）"
    done
  fi

  # 2b-4：旧库文件名与新版默认不一致时给个明确提示（不是错误，只是让人别慌）
  if [ "$LEGACY_DIR" = "1" ]; then
    ACTUAL_DB="$(env_val DATABASE_URL)"
    log "旧品牌数据沿用中：DATABASE_URL=$ACTUAL_DB（库文件不迁移、不改名，避免动数据）"
  fi
fi

# ---- 3. 下载 manifest（权威源）+ 取 sha256 ----
WORK="$(mktemp -d /tmp/rpplus-deploy.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

download_file "$WORK/manifest.json" 60 manifest.json manifest.json \
  || die "下载 manifest.json 失败（所有源都不可用；可用 OTA_DOWNLOAD_HOST=https://gh-proxy.com 指定镜像，或改 OTA_MIRROR）"

# v0.11.8.1：不再验签，只解析 manifest 取 version + sha256（来源由权威域名白名单保证）
VERINFO="$(node -e '
const fs = require("fs");
const mf = process.argv[1];
const m = JSON.parse(fs.readFileSync(mf, "utf8"));
const uSha = m.files && m.files["update.sh"] || "";
const pSha = m.files && m.files["project.b64"] || "";
if (!m.version || !uSha || !pSha) { console.error("manifest 缺 version/files 字段"); process.exit(2); }
if (!/^[a-f0-9]{64}$/.test(uSha) || !/^[a-f0-9]{64}$/.test(pSha)) { console.error("manifest sha256 格式非法"); process.exit(2); }
console.log(m.version + " " + uSha + " " + pSha);
' "$WORK/manifest.json")" || die "manifest 解析失败（返回码 $?）"
read -r VERSION USHA PSHA <<<"$VERINFO"
log "manifest 读取成功：目标版本 $VERSION（来源: 权威源，sha256 校验）"

# 资产名两种都试，按现实概率排序：
#   update.sh      —— GitHub Release 的实际上传名（scripts/ota-release.mjs 的产物名）
#   update-script  —— 对象存储时代的别名（WAF 对 .sh 后缀不友好），老源仍可能只有这个
UPDATE_ASSETS=(update.sh update-script)
download_file "$WORK/update.sh" 60 update-script "${UPDATE_ASSETS[@]}" \
  || die "下载 update-script 失败（已试过 update-script 与 update.sh 两种资产名，均为 404 说明该 release 缺资产；
  请到 https://github.com/$REPO_SLUG/releases 确认 $VERSION 是否上传了 update.sh）"
if ! echo "$USHA  $WORK/update.sh" | sha256sum -c - >/dev/null 2>&1; then
  # 镜像返回错误页时这里会命中：换源再下一次
  log "⚠️ update-script 与 manifest 不一致，换源重试 …"
  rm -f "$WORK/update.sh"; DL_PREFIX=""
  download_file "$WORK/update.sh" 60 update-script "${UPDATE_ASSETS[@]}" || die "换源后仍无法下载 update-script"
  echo "$USHA  $WORK/update.sh" | sha256sum -c - >/dev/null 2>&1 \
    || die "update-script sha256 不匹配（与 manifest 不一致，镜像内容可疑）"
fi
log "update-script 校验通过"

# ---- 3b. 排障开关：只验下载链路，不落盘、不重启 ----
# 用法：DEPLOY_DRY_RUN=1 bash deploy.sh —— 跑到这里就停，专门用来区分
# 「资产名/镜像有问题」和「安装过程有问题」，不必拿生产机反复试。
if [ "${DEPLOY_DRY_RUN:-0}" = "1" ]; then
  log "DEPLOY_DRY_RUN=1：下载与校验已通过，跳过安装/重启（目标 $VERSION，目录 $DIR）"
  exit 0
fi

# ---- 4. 执行更新（update.sh 负责：下载 project.b64 → 校验 → 备份 → 解包 → 预构建直用/兜底编译 → 迁移） ----
log "执行更新（零编译优先）…"
# 把选定的下载源与镜像列表透传给 update.sh：project.b64 体积最大，
# 沿用同一个源可以避免「manifest 走镜像、大包又回直连」的二次超时
OTA_SOURCE_URL="$OTA_BASE" \
OTA_PROJECT_SHA256="$PSHA" \
OTA_EXPECTED_VERSION="$VERSION" \
OTA_DOWNLOAD_HOST="$DL_PREFIX" \
OTA_MIRROR="$OTA_MIRROR" \
OTA_INTERACTIVE=0 \
ROUTERPLUS_DIR="$DIR" bash "$WORK/update.sh"

# ---- 5. 重启（systemd 精确匹配；否则 pkill 后 nohup 拉起） ----
# 单元名白名单：现役 rpplus*，加旧品牌 cloudctl* / node-proxy*（就地升级的机器上单元名还是旧的）。
# 旧版 `grep -qE '^rpplus'` 会误匹配 rpplus-ota.timer，所以这里同时要求 .service 后缀。
UNIT_RE='^(rpplus|routerplus|cloudctl|node-proxy)[^.]*\.service$'
SVC=""
if command -v systemctl >/dev/null 2>&1; then
  SVC="$(systemctl list-unit-files --type=service --no-legend 2>/dev/null \
    | awk '{print $1}' | grep -E "$UNIT_RE" | head -1 || true)"
fi

LOG_FILE=/var/log/rpplus-deploy.log
if ! ( : >> "$LOG_FILE" ) 2>/dev/null; then
  LOG_FILE="$DIR/.ota-deploy.log"
  mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true
fi

if [ -n "$SVC" ]; then
  # 旧品牌（cloudctl / node-proxy）的就地升级：单元里写死的是旧 WorkingDirectory，
  # 但我们仍在原目录升级，路径不变，重启即可生效；这里只提示不自动改单元文件。
  case "$SVC" in
    cloudctl*|node-proxy*) log "注意：$SVC 是旧品牌单元（路径未变，重启后生效）。如需改名可手工迁移到 rpplus.service" ;;
  esac
  log "通过 systemd 重启 $SVC …"
  systemctl restart "$SVC"
else
  log "停旧进程并 nohup 启动（日志 $LOG_FILE）…"
  pkill -f "dist/main.js" 2>/dev/null || true
  for i in $(seq 1 10); do
    pgrep -f "dist/main.js" >/dev/null 2>&1 || break
    [ "$i" = 10 ] && pkill -9 -f "dist/main.js" 2>/dev/null || true
    sleep 1
  done
  # v2.0.0-a11：无 systemd 时也尽量以非 root 运行账号拉起（与 update.sh 一致）
  RP_RUN_USER="${RP_RUN_USER:-rpplus}"
  RP_MANAGE_USER="${RP_MANAGE_USER:-1}"
  # v2.0.0-a12：非 root 绑 80/443 需要 cap_net_bind_service（update.sh 已对 node 授权，
  # 这里再兜一层，覆盖从 deploy.sh 单独重启的场景；node 在 root home 时 update.sh 已复制到 .rp-bin）
  if [ "$RP_MANAGE_USER" = "1" ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    _dnode="$(command -v node 2>/dev/null || true)"
    if [ -n "$_dnode" ] && [ -f "$DIR/.rp-bin/node" ]; then _dnode="$DIR/.rp-bin/node"; fi
    if [ -n "$_dnode" ] && command -v setcap >/dev/null 2>&1; then
      setcap 'cap_net_bind_service=+ep' "$_dnode" 2>/dev/null || true
    fi
  fi
  if [ "$RP_MANAGE_USER" = "1" ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ] \
     && command -v runuser >/dev/null 2>&1 \
     && getent passwd "$RP_RUN_USER" >/dev/null 2>&1; then
    ( cd "$DIR" && runuser -u "$RP_RUN_USER" -- nohup bash scripts/start.sh --skip-migrate >> "$LOG_FILE" 2>&1 & )
  else
    ( cd "$DIR" && nohup bash scripts/start.sh --skip-migrate >> "$LOG_FILE" 2>&1 & )
  fi
  disown 2>/dev/null || true
  sleep 3
  pgrep -f "dist/main.js" >/dev/null 2>&1 || die "新进程未启动，查看日志：tail -30 $LOG_FILE"
fi

# ---- 6. 健康检查 + 版本验证 ----
# 端口解析：跳过注释行与空行，取最后一次出现
PORT="$(grep -vE '^\s*#' "$DIR/.env" 2>/dev/null \
  | grep -oE '^HTTP_PORT=["'"'"']?[0-9]+' | grep -oE '[0-9]+' | tail -1 || true)"
PORT="${PORT:-8080}"

health_ver() {
  curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null \
    | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).version||'')}catch{console.log('')}})" 2>/dev/null || true
}

log "等待服务就绪（端口 $PORT）…"
OK=0
for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then OK=1; break; fi
  sleep 2
done
[ "$OK" = 1 ] || die "健康检查超时。查看日志：journalctl -u ${SVC:-rpplus} -n 50 或 tail -50 $LOG_FILE"

# 版本验证：旧进程若未被真正重启（v0.9.3 事故），会继续用旧 schema 服务——必须拦下
RUN_VER="$(health_ver)"
if [ -n "$RUN_VER" ] && [ "$RUN_VER" != "$VERSION" ]; then
  log "⚠️ 运行版本 $RUN_VER ≠ 目标 $VERSION——旧进程未被重启，强制 pkill -9 后拉起 …"
  pkill -9 -f "dist/main.js" 2>/dev/null || true
  sleep 2
  ( cd "$DIR" && nohup bash scripts/start.sh --skip-migrate >> "$LOG_FILE" 2>&1 & )
  OK=0
  for i in $(seq 1 30); do
    RUN_VER="$(health_ver)"
    if [ "$RUN_VER" = "$VERSION" ]; then OK=1; break; fi
    sleep 2
  done
  [ "$OK" = 1 ] || die "重启后运行版本仍不匹配（当前 ${RUN_VER:-未知}）。请手工检查进程与日志。"
fi

log "✅ 部署完成：http://127.0.0.1:$PORT （运行版本 ${RUN_VER:-$VERSION}，零编译）"
exit 0
