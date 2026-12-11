#!/usr/bin/env bash
# =============================================================================
# .env / DATABASE_URL 解析（start.sh 与 ota/update.sh 共用）
#
# 背景（v1.0.1 事故）：迁移步骤原来是 `set -a; . ./.env; set +a`，只要 .env 里
# 没有有效的 DATABASE_URL，Prisma 就直接报
#   Error code: P1012 / Environment variable not found: DATABASE_URL
# 而老 cloudctl-lab 装机常常把 DATABASE_URL 写在 systemd 单元里
# （Environment= / EnvironmentFile=），.env 里根本没有这一行 —— 于是升级在
# 「应用数据库迁移」一步失败，机器停在半升级状态。
#
# 所以这里不再假设「.env 里一定有」，按可信度依次找：
#   1. 部署目录 .env（容错解析：BOM / CRLF / export 前缀 / 引号 / 行尾空格）
#   2. packages/server/.env、packages/server/prisma/.env（Prisma 自己的查找位置）
#   3. 现役 systemd 单元：EnvironmentFile= 指向的文件、Environment=DATABASE_URL=
#   4. 目录里实际存在的 .db 文件（老机器库名可能叫 cloudctl.db / node-proxy.db）
#   5. 都没有 → 交给调用方决定（默认 file:./data/rpplus.db，与 .env.example 一致）
#
# 注意：ota/update.sh 里有一份**内联副本**（它是下载后单独执行的资产，不能
# source 目标目录里的文件）。两份内容由 test/db-url.spec.ts 断言逐字一致，
# 改这里时记得同步那份（文件里标了 rp-dburl 区块）。
# =============================================================================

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
