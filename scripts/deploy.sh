#!/usr/bin/env bash
# =============================================================================
# rpplus 一键部署/升级（预构建通道：设备端零编译，低内存设备友好）
#
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh | bash
#   curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh | bash
#   curl ... | OTA_VERSION=2.0.0-b3 bash          # 固定版本
#   curl ... | OTA_BASE='https://.../download/2.0.0-b3' bash   # 直接给源（最高优先级）
#
# 环境变量（可选）：
#   OTA_BASE / OTA_VERSION    指定更新源 / 版本 tag（指定后跳过版本选择）
#   ROUTERPLUS_DIR            部署目录（默认自动探测）
#   OTA_DOWNLOAD_HOST         强制下载主机前缀（跳过交互）
#   OTA_MIRROR                自动镜像列表，逗号分隔；off 关闭
#   OTA_INTERACTIVE           1=强制交互；0=从不提问（管道/定时任务默认 0）
#
# 交互（dpkg 风格）：有 whiptail/dialog 时用 curses 菜单 + 下载进度条；
#   没有则用纯 bash 菜单；无 TTY（curl|bash / 定时任务）自动选最新正式版。
#   版本选择把"最新正式版""最新测试版"置顶，其后是全部历史版本。
#
# 与旧版的差异：版本从 GitHub Releases 拉取；下载源镜像自动切换；
#   重启与健康检查对齐 Rust 五进程（start.sh → rp-bootstrap + /api/health + 产品版本）。
# =============================================================================
set -euo pipefail

OTA_BASE="${OTA_BASE:-}"

# ---- 输出：默认简洁，关键状态带符号，日志带时间戳 ----
QUIET=0
log()  { [ "$QUIET" = 1 ] || echo "[deploy] $*"; }
ok()   { [ "$QUIET" = 1 ] || echo "  ✓ $*"; }
warn() { [ "$QUIET" = 1 ] || echo "  ! $*"; }
step() { echo "▶ $*"; }
die()  { echo "✗ 错误：$*" >&2; exit 1; }

command -v curl >/dev/null || die "缺 curl，请先安装"
command -v node >/dev/null || die "缺 node（请先安装 Node.js ≥20）"

# ---- 交互能力探测 + dpkg 风格 TUI ----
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

# whiptail(dialog) 是 dpkg/debconf 用的同一套 curses 菜单；缺失时降级纯 bash
TUI_BIN=""
if can_ask; then
  command -v whiptail >/dev/null 2>&1 && TUI_BIN="whiptail"
  if [ -z "$TUI_BIN" ] && command -v dialog >/dev/null 2>&1; then
    TUI_BIN="dialog"
  fi
fi

# ui_menu <标题> <提示> <默认tag> <"tag|显示文本" ...>  →  stdout 输出选中 tag
# 无交互/TUI 不可用时回显 default。菜单项 tag 唯一（即版本号）。
ui_menu() {
  local title="$1" prompt="$2" default="$3"; shift 3
  local -a opts=("$@")
  [ "${#opts[@]}" -eq 0 ] && { printf '%s' "$default"; return 0; }
  can_ask || { printf '%s' "$default"; return 0; }

  local o tag label
  if [ -n "$TUI_BIN" ]; then
    local -a w=()
    for o in "${opts[@]}"; do
      tag="${o%%|*}"; label="${o#*|}"
      w+=("$tag" "$label")
    done
    local out=""
    if [ -t 0 ]; then
      out="$("$TUI_BIN" --title "$title" --menu "$prompt" 22 82 14 "${w[@]}" 3>&1 1>&2 2>&3 2>/dev/null || true)"
    elif open_tty; then
      out="$("$TUI_BIN" --title "$title" --menu "$prompt" 22 82 14 "${w[@]}" <&"$TTY_FD" 3>&1 1>&2 2>&3 || true)"
      exec {TTY_FD}>&-
    fi
    if [ -n "$out" ]; then printf '%s' "$out"; else printf '%s' "$default"; fi
    return 0
  fi

  # 纯 bash 菜单：列出选项 + 数字编号
  say ""
  say "  — $title —"
  say "  $prompt"
  local -a tags=() labels=() i
  for o in "${opts[@]}"; do tags+=("${o%%|*}"); labels+=("${o#*|}"); done
  for i in "${!tags[@]}"; do say "$(printf '  %2d) %s' "$((i + 1))" "${labels[$i]}")"; done
  local choice
  for _ in 1 2 3; do
    ask "$(printf '  选择 [默认 1]: ')" choice
    choice="${choice:-1}"
    if printf '%s' "$choice" | grep -qE '^[0-9]+$' \
       && [ "$choice" -ge 1 ] && [ "$choice" -le "${#tags[@]}" ]; then
      printf '%s' "${tags[$((choice - 1))]}"
      return 0
    fi
    warn "请输入 1-${#tags[@]} 之间的编号"
  done
  printf '%s' "$default"
}

# ---- 下载源 ----
is_safe_url() { printf '%s' "$1" | grep -qE '^https?://[A-Za-z0-9._~:/-]+$'; }
host_label() { if [ -z "$1" ]; then printf '直连'; else printf '%s' "$(printf '%s' "$1" | sed -E 's#^https?://##; s#/+$##')"; fi; }
wrap_url() { if [ -z "$1" ]; then printf '%s' "$2"; else printf '%s/%s' "$1" "$2"; fi; }

OTA_MIRROR="${OTA_MIRROR:-https://gh-proxy.com/,https://ghfast.top/}"
case "$OTA_MIRROR" in
  off|none|0|'') AUTO_MIRRORS=() ;;
  *) IFS=',' read -r -a AUTO_MIRRORS <<< "$OTA_MIRROR" ;;
esac

DL_PREFIX=""
if [ -n "${OTA_DOWNLOAD_HOST:-}" ]; then
  if is_safe_url "${OTA_DOWNLOAD_HOST%/}"; then
    DL_PREFIX="${OTA_DOWNLOAD_HOST%/}"
    log "按 OTA_DOWNLOAD_HOST 指定下载源：$(host_label "$DL_PREFIX")"
  else
    warn "OTA_DOWNLOAD_HOST 不是合法 http(s) 地址，忽略"
  fi
fi

choose_download_host() {
  [ -n "$DL_PREFIX" ] && return 0
  can_ask || return 0
  local candidates=() opts=() i custom orig_host m
  orig_host="$(printf '%s' "$OTA_BASE" | sed -E 's#^https?://##; s#/.*##')"
  candidates+=(""); opts+=("|直连 GitHub（$orig_host）· 推荐")
  for m in "${AUTO_MIRRORS[@]}"; do
    m="${m%/}"; is_safe_url "$m" || continue
    candidates+=("$m"); opts+=("$m|镜像 $(host_label "$m")")
  done
  candidates+=("__custom__"); opts+=("__custom__|手动输入镜像地址")
  local total=$(( ${#opts[@]} + 1 ))
  opts+=("__auto__|自动尝试（直连失败依次换镜像）· 默认")
  local picked
  picked="$(ui_menu "下载源" "直连超时可换镜像：" "__auto__" "${opts[@]}")"
  case "$picked" in
    __auto__) log "使用自动切换（直连 → 镜像）"; return 0 ;;
    __custom__)
      ask "  镜像前缀（形如 https://gh-proxy.com，留空取消）: " custom
      custom="${custom%/}"
      if [ -n "$custom" ] && is_safe_url "$custom"; then
        DL_PREFIX="$custom"; log "下载源：$(host_label "$DL_PREFIX")"
      else
        log "已取消，改为自动切换"
      fi
      return 0
      ;;
    "")
      log "下载源：直连"; return 0 ;;
    *)
      DL_PREFIX="$picked"; log "下载源：$(host_label "$DL_PREFIX")"; return 0 ;;
  esac
}

# curl 进度：交互且有 stderr 终端时用 -# 画进度条，否则静默（捕获 http_code）
CURL_PROGRESS_MODE=silent
if can_ask && [ -t 2 ]; then CURL_PROGRESS_MODE=bar; fi

# download_file <目标文件> <超时> <描述> <资产名...>
download_file() {
  local dst="$1" maxsec="$2" desc="$3"; shift 3
  local rels=("$@")
  local prefixes=() m
  if [ -n "$DL_PREFIX" ]; then
    prefixes+=("$DL_PREFIX")
    for m in "${AUTO_MIRRORS[@]}"; do
      m="${m%/}"; is_safe_url "$m" || continue
      [ "$m" = "$DL_PREFIX" ] && continue
      prefixes+=("$m")
    done
  else
    prefixes+=("")
    for m in "${AUTO_MIRRORS[@]}"; do
      m="${m%/}"; is_safe_url "$m" || continue
      prefixes+=("$m")
    done
  fi

  local rel prefix url code out hint attempt=0
  for rel in "${rels[@]}"; do
    for prefix in "${prefixes[@]}"; do
      attempt=$((attempt + 1))
      url="$(wrap_url "$prefix" "$OTA_BASE/$rel")"
      if [ "$CURL_PROGRESS_MODE" = bar ]; then
        out="$(curl -# -L --retry 1 --retry-delay 1 --connect-timeout 10 --max-time "$maxsec" \
            --speed-time 20 --speed-limit 1024 -o "$dst" -w '%{http_code}' "$url" 2>/dev/tty)" || true
      else
        out="$(curl -sSL --retry 1 --retry-delay 1 --connect-timeout 10 --max-time "$maxsec" \
            --speed-time 20 --speed-limit 1024 -o "$dst" -w '%{http_code}' "$url" 2>/dev/null)" || true
      fi
      code="${out: -3}"; code="${code:-000}"
      if [ "$code" = "200" ] && [ -s "$dst" ]; then
        [ "$attempt" -gt 1 ] && ok "已通过 $(host_label "$prefix") 下载 $desc（资产名 $rel）"
        return 0
      fi
      case "$code" in
        404) hint="资产不存在（release 里没有 $rel）" ;;
        000) hint="连接失败/超时" ;;
        5??) hint="镜像故障" ;;
        *)   hint="HTTP $code" ;;
      esac
      warn "$(host_label "$prefix") 下载 $desc 失败：$hint"
    done
  done
  return 1
}

# ---- 版本选择：GitHub Releases；置顶最新正式版 + 最新测试版 ----
REPO_SLUG="fzsz-mrjiang32/RouterPlus"
RELEASES_API="https://api.github.com/repos/$REPO_SLUG/releases?per_page=30"
valid_tag() { printf '%s' "$1" | grep -qE '^[A-Za-z0-9][A-Za-z0-9._-]*$'; }

fetch_releases_json() {
  local dst="$1" m p
  local hdr=(-H 'Accept: application/vnd.github+json' -H 'User-Agent: rpplus-deploy')
  local prefixes=()
  [ -n "$DL_PREFIX" ] && prefixes+=("$DL_PREFIX")
  prefixes+=("")
  for m in "${AUTO_MIRRORS[@]}"; do
    m="${m%/}"; is_safe_url "$m" || continue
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
  if [ -n "${OTA_BASE:-}" ]; then
    log "使用指定更新源：$OTA_BASE"
    return 0
  fi
  local rtmp; rtmp="$(mktemp -d /tmp/rpplus-rel.XXXXXX)"
  local tag=""

  if [ -n "${OTA_VERSION:-}" ]; then
    tag="v${OTA_VERSION#v}"
    valid_tag "$tag" || { rm -rf "$rtmp"; die "OTA_VERSION 格式非法：$OTA_VERSION"; }
    log "按 OTA_VERSION 指定版本：$tag"
  else
    fetch_releases_json "$rtmp/releases.json" || {
      rm -rf "$rtmp"
      die "拉取发布列表失败（api.github.com 不可达）。请改用 OTA_VERSION 或 OTA_BASE 指定。"
    }
    # 输出：type \t tag \t label。type ∈ stable|beta|alpha|other
    # stable=tag 无预发布后缀；beta=-b/-rc；alpha=-a；其余 other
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
      const parse = t => {
        const s = String(t).replace(/^v/, "");
        const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([a-z]+)(\d+)?)?/i);
        if (!m) return null;
        return { maj:+m[1], min:+m[2], pat:+m[3], kind:(m[4]||"").toLowerCase(), num:+(m[5]||0) };
      };
      const cmp = (a, b) => {
        const x = parse(a.tag_name), y = parse(b.tag_name);
        if (!x || !y) return String(b.published_at||"").localeCompare(String(a.published_at||""));
        return y.maj-x.maj || y.min-x.min || y.pat-x.pat || y.num-x.num
            || String(b.published_at||"").localeCompare(String(a.published_at||""));
      };
      const kindOf = t => {
        const p = parse(t);
        if (!p) return "other";
        if (!p.kind) return "stable";
        if (p.kind === "b" || p.kind === "rc") return "beta";
        return "alpha";
      };
      rels.sort(cmp);
      for (const r of rels) {
        const k = kindOf(r.tag_name);
        const name = String(r.name || "").replace(/[\t\r\n]/g, " ").slice(0, 46);
        const day = String(r.published_at || "").slice(0, 10);
        const mark = k === "stable" ? "正式版" : k === "beta" ? "测试版" : k === "alpha" ? "Alpha" : "";
        console.log([k, r.tag_name, r.tag_name + "  " + name + "  [" + mark + (day ? " · " + day : "") + "]"].join("\t"));
      }
    ' "$rtmp/releases.json")"
    rc=$?
    set -e
    [ "$rc" = 2 ] && { rm -rf "$rtmp"; die "发布列表格式异常"; }
    [ "$rc" = 3 ] && { rm -rf "$rtmp"; die "该仓库暂无可用 Release，请用 OTA_BASE 指定"; }

    local -a all_tags=() all_labels=()
    local kind t label stable_tag="" beta_tag=""
    while IFS=$'\t' read -r kind t label; do
      [ -z "$t" ] && continue
      if [ "$kind" = stable ] && [ -z "$stable_tag" ]; then stable_tag="$t"; fi
      if [ "$kind" = beta ] && [ -z "$beta_tag" ]; then beta_tag="$t"; fi
      all_tags+=("$t"); all_labels+=("$label")
    done <<< "$list"
    [ "${#all_tags[@]}" -eq 0 ] && { rm -rf "$rtmp"; die "发布列表为空，请用 OTA_BASE 指定"; }

    # 置顶：最新正式版 → 最新测试版 → 其余（去重，含置顶项本身）
    local -a opts=() seen=()
    if [ -n "$stable_tag" ]; then
      opts+=("$stable_tag|★ 最新正式版  ·  $stable_tag")
      seen+=("$stable_tag")
    fi
    if [ -n "$beta_tag" ]; then
      opts+=("$beta_tag|★ 最新测试版  ·  $beta_tag")
      seen+=("$beta_tag")
    fi
    local i dup s t2
    for i in "${!all_tags[@]}"; do
      t2="${all_tags[$i]}"; dup=0
      for s in "${seen[@]}"; do [ "$s" = "$t2" ] && { dup=1; break; }; done
      [ "$dup" = 0 ] && opts+=("$t2|${all_labels[$i]}")
    done

    # 默认选最新正式版，其次最新测试版
    local default="${stable_tag:-${beta_tag:-${all_tags[0]}}}"
    tag="$(ui_menu "选择版本" "已置顶最新正式版与测试版：" "$default" "${opts[@]}")"
  fi

  OTA_BASE="https://github.com/$REPO_SLUG/releases/download/$tag"
  rm -rf "$rtmp"
  log "目标版本：$tag"
}

resolve_version
choose_download_host

# ---- 1. 定位部署目录（保留旧品牌路径，避免数据"丢失"） ----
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
if printf '%s' "$DIR" | grep -qE 'cloudctl-lab|node-proxy-mitm'; then
  log "旧品牌目录：就地升级，.env / 数据库 / rule-assets 全部保留"
fi

# ---- 2. 备份 .env 与数据库 ----
BK=/tmp/rpplus-backup
mkdir -p "$BK"
TS="$(date +%s)"
[ -f "$DIR/.env" ] && cp "$DIR/.env" "$BK/.env.$TS"
[ -d "$DIR/packages/server/prisma/data" ] && cp -a "$DIR/packages/server/prisma/data" "$BK/data.$TS"
[ -d "$DIR/packages/server/data" ] && cp -a "$DIR/packages/server/data" "$BK/rule-assets.$TS"
for up in "$DIR/packages/server/upload" "$DIR/packages/server/data/upload" "$DIR/upload"; do
  [ -d "$up" ] && cp -a "$up" "$BK/upload.$(basename "$up").$TS"
done

# ---- 2b. .env 修补：补齐缺失键、指回真实库，不覆盖已有值 ----
env_val() { sed -n "s/^[[:space:]]*$1=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*$/\1/p" "$DIR/.env" 2>/dev/null | tail -1; }
env_has() { grep -qE "^[[:space:]]*$1=" "$DIR/.env" 2>/dev/null; }
if [ -f "$DIR/.env" ]; then
  DB_URL="$(env_val DATABASE_URL)"
  if [ -n "$DB_URL" ]; then
    DB_REL="${DB_URL#file:}"
    case "$DB_REL" in /*) DB_PATH="$DB_REL" ;; *) DB_PATH="$DIR/packages/server/prisma/${DB_REL#./}" ;; esac
    if [ ! -f "$DB_PATH" ]; then
      CAND=""
      for f in rpplus.db cloudctl.db node-proxy.db; do
        [ -f "$DIR/packages/server/prisma/data/$f" ] && { CAND="$DIR/packages/server/prisma/data/$f"; break; }
      done
      [ -z "$CAND" ] && CAND="$(ls -1 "$DIR/packages/server/prisma/data/"*.db 2>/dev/null | head -1 || true)"
      if [ -n "$CAND" ]; then
        NEW_URL="file:$CAND"
        case "$CAND" in "$DIR"/packages/server/prisma/data/*) NEW_URL="file:./data/$(basename "$CAND")" ;; esac
        sed -i "s|^[[:space:]]*DATABASE_URL=.*|DATABASE_URL=\"$NEW_URL\"|" "$DIR/.env"
        log "DATABASE_URL 指向不存在的库，已改指真实库：$NEW_URL"
      fi
    fi
  fi
  for k in OTA_ENFORCE_SIGNATURE OTA_SIGN_PUBKEY; do
    env_has "$k" && sed -i "s|^[[:space:]]*$k=|# [v1.0.1 已废弃：验签改为权威源+sha256] $k=|" "$DIR/.env"
  done
  if [ -f "$DIR/.env.example" ]; then
    ADDED=0
    while IFS= read -r line; do
      k="${line%%=*}"
      case "$k" in
        DATABASE_URL|ADMIN_PASSWORD|JWT_SECRET|OTA_ENFORCE_SIGNATURE|OTA_SIGN_PUBKEY) continue ;;
      esac
      if ! env_has "$k"; then printf '%s\n' "$line" >> "$DIR/.env"; ADDED=$((ADDED + 1)); fi
    done < <(grep -E '^[A-Z][A-Z0-9_]*=' "$DIR/.env.example" 2>/dev/null || true)
    [ "$ADDED" -gt 0 ] && log "已从 .env.example 补齐 $ADDED 个缺失配置项（不覆盖已有值）"
    if ! env_has ADMIN_PASSWORD; then
      log "! .env 未设置 ADMIN_PASSWORD：首次启动会生成随机口令到 data/admin-password"
    fi
  fi
fi

# ---- 3. 下载 manifest（权威源）+ 取 sha256 ----
WORK="$(mktemp -d /tmp/rpplus-deploy.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
step "下载版本元数据"
download_file "$WORK/manifest.json" 60 manifest.json manifest.json \
  || die "下载 manifest.json 失败（可用 OTA_DOWNLOAD_HOST 指定镜像）"
VERINFO="$(node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const uSha = m.files && m.files["update.sh"] || "";
const pSha = m.files && m.files["project.b64"] || "";
if (!m.version || !uSha || !pSha) { console.error("manifest 缺 version/files 字段"); process.exit(2); }
if (!/^[a-f0-9]{64}$/.test(uSha) || !/^[a-f0-9]{64}$/.test(pSha)) { console.error("manifest sha256 格式非法"); process.exit(2); }
console.log(m.version + " " + uSha + " " + pSha);
' "$WORK/manifest.json")" || die "manifest 解析失败"
read -r VERSION USHA PSHA <<<"$VERINFO"
log "目标版本 $VERSION（权威源 + sha256 校验）"

step "下载更新脚本"
UPDATE_ASSETS=(update.sh update-script)
download_file "$WORK/update.sh" 60 update-script "${UPDATE_ASSETS[@]}" \
  || die "下载 update-script 失败（两种资产名均为 404，说明该 release 缺资产；请到 releases 页确认 $VERSION 是否上传）"
if ! echo "$USHA  $WORK/update.sh" | sha256sum -c - >/dev/null 2>&1; then
  warn "update-script 与 manifest 不一致，换源重试"
  rm -f "$WORK/update.sh"; DL_PREFIX=""
  download_file "$WORK/update.sh" 60 update-script "${UPDATE_ASSETS[@]}" || die "换源后仍无法下载 update-script"
  echo "$USHA  $WORK/update.sh" | sha256sum -c - >/dev/null 2>&1 \
    || die "update-script sha256 不匹配（镜像内容可疑）"
fi
ok "update-script 校验通过"

# 排障开关：只验下载链路
if [ "${DEPLOY_DRY_RUN:-0}" = "1" ]; then
  log "DEPLOY_DRY_RUN=1：下载与校验通过，跳过安装/重启（目标 $VERSION）"
  exit 0
fi

# ---- 4. 执行更新（update.sh 负责下载 project.b64 → 校验 → 备份 → 解包 → 迁移） ----
step "执行更新（零编译优先）"
OTA_SOURCE_URL="$OTA_BASE" \
OTA_PROJECT_SHA256="$PSHA" \
OTA_EXPECTED_VERSION="$VERSION" \
OTA_DOWNLOAD_HOST="$DL_PREFIX" \
OTA_MIRROR="$OTA_MIRROR" \
OTA_INTERACTIVE=0 \
ROUTERPLUS_DIR="$DIR" bash "$WORK/update.sh"

# ---- 5. 重启（systemd 精确匹配；否则停旧进程后 nohup 拉起 Rust 五进程） ----
step "重启服务"
UNIT_RE='^(rpplus|routerplus|cloudctl|node-proxy)[^.]*\.service$'
SVC=""
if command -v systemctl >/dev/null 2>&1; then
  SVC="$(systemctl list-unit-files --type=service --no-legend 2>/dev/null \
    | awk '{print $1}' | grep -E "$UNIT_RE" | head -1 || true)"
fi
LOG_FILE=/var/log/rpplus-deploy.log
if ! ( : >> "$LOG_FILE" ) 2>/dev/null; then
  LOG_FILE="$DIR/.ota-deploy.log"; mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true
fi

# 停进程：同时识别旧 NestJS(dist/main.js) 与 Rust 五进程（rp-bootstrap / rp-*）
stop_all() {
  pkill -f 'dist/main.js' 2>/dev/null || true
  pkill -f 'rp-bootstrap' 2>/dev/null || true
  pkill -f 'rust/target/release/rp-' 2>/dev/null || true
  local i
  for i in $(seq 1 10); do
    pgrep -f 'dist/main.js|rp-bootstrap|rust/target/release/rp-' >/dev/null 2>&1 || break
    sleep 1
  done
  pkill -9 -f 'dist/main.js' 2>/dev/null || true
  pkill -9 -f 'rust/target/release/rp-' 2>/dev/null || true
}

if [ -n "$SVC" ]; then
  case "$SVC" in
    cloudctl*|node-proxy*) warn "$SVC 是旧品牌单元（路径未变，重启后生效）" ;;
  esac
  log "通过 systemd 重启 $SVC"
  stop_all
  systemctl restart "$SVC"
else
  log "停旧进程并 nohup 拉起 Rust 五进程（日志 $LOG_FILE）"
  stop_all
  RP_RUN_USER="${RP_RUN_USER:-rpplus}"
  RP_MANAGE_USER="${RP_MANAGE_USER:-1}"
  if [ "$RP_MANAGE_USER" = "1" ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ] \
     && command -v runuser >/dev/null 2>&1 && getent passwd "$RP_RUN_USER" >/dev/null 2>&1; then
    ( cd "$DIR" && runuser -u "$RP_RUN_USER" -- nohup bash scripts/start.sh >> "$LOG_FILE" 2>&1 & )
  else
    ( cd "$DIR" && nohup bash scripts/start.sh >> "$LOG_FILE" 2>&1 & )
  fi
  disown 2>/dev/null || true
  sleep 3
  pgrep -f 'rp-bootstrap|rust/target/release/rp-' >/dev/null 2>&1 \
    || die "新进程未启动，查看日志：tail -30 $LOG_FILE"
fi

# ---- 6. 健康检查 + 版本验证（/api/health，产品版本） ----
PORT="$(grep -vE '^\s*#' "$DIR/.env" 2>/dev/null \
  | grep -oE '^HTTP_PORT=["'"'"']?[0-9]+' | grep -oE '[0-9]+' | tail -1 || true)"
PORT="${PORT:-8080}"
health_body() {
  curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null \
    || curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null \
    || true
}
health_ver() {
  health_body | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).version||'')}catch{console.log('')}})" 2>/dev/null
}

log "等待服务就绪（端口 $PORT）"
OK=0
for i in $(seq 1 20); do
  health_body | grep -q '"ok"' && { OK=1; break; }
  sleep 2
done
[ "$OK" = 1 ] || die "健康检查超时。查看日志：journalctl -u ${SVC:-rpplus} -n 50 或 tail -50 $LOG_FILE"

RUN_VER="$(health_ver)"
if [ -n "$RUN_VER" ] && [ "$RUN_VER" != "$VERSION" ]; then
  log "运行版本 $RUN_VER ≠ 目标 $VERSION——旧进程未真正重启，强制清理后重新拉起"
  stop_all
  ( cd "$DIR" && nohup bash scripts/start.sh >> "$LOG_FILE" 2>&1 & )
  OK=0
  for i in $(seq 1 30); do
    RUN_VER="$(health_ver)"
    [ "$RUN_VER" = "$VERSION" ] && { OK=1; break; }
    sleep 2
  done
  [ "$OK" = 1 ] || die "重启后版本仍不匹配（当前 ${RUN_VER:-未知}），请手工检查进程与日志"
fi

echo "✓ 部署完成：http://127.0.0.1:$PORT （运行版本 ${RUN_VER:-$VERSION}，零编译）"
exit 0
