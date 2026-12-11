#!/usr/bin/env bash
# =============================================================================
# 单进程启动脚本：幂等迁移 + 起服务。
#
# README 与 package.json 的 `pnpm start` 都指向这里；之前这个文件不存在，
# 导致文档里写的启动方式一跑就报 "No such file or directory"。
#
# 用法：
#   bash scripts/start.sh                 # 迁移 + 启动
#   bash scripts/start.sh --skip-migrate  # 只启动（迁移由外部负责）
#   bash scripts/start.sh --print-db-url  # 只打印解析到的 DATABASE_URL（排障）
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_MIGRATE=0
PRINT_DB_URL=0
for arg in "$@"; do
  case "$arg" in
    --skip-migrate) SKIP_MIGRATE=1 ;;
    --print-db-url) PRINT_DB_URL=1 ;;
    -h|--help)
      sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "[start] 未知参数: $arg" >&2
      exit 2
      ;;
  esac
done

# shellcheck source=scripts/lib/env.sh
. scripts/lib/env.sh

# .env 在仓库根目录；服务端 src/env.ts 也会读，但迁移脚本是独立进程，这里先导出。
# 单行语法怪（BOM/CRLF/未加引号的 &）不该让整个启动失败——解析器随后兜底 DATABASE_URL。
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env || echo "[start] 警告：.env 有无法解析的行，已跳过；DATABASE_URL 由解析器兜底" >&2
  set +a
fi

# DATABASE_URL：.env 里没有时（老 cloudctl-lab 装机常把它写在 systemd 单元里）
# 依次从 systemd 单元、目录里实际存在的 .db 推出来，否则迁移会直接 P1012。
DB_URL="$(rp_resolve_db_url "$PWD")"
if [ -z "$DB_URL" ]; then
  DB_URL="file:./data/rpplus.db"
fi
export DATABASE_URL="$DB_URL"

if [ "$PRINT_DB_URL" = 1 ]; then
  printf '%s\n' "$DATABASE_URL"
  exit 0
fi

# 端口：平台注入的 PORT 优先，其次 HTTP_PORT，最后 8080
export HTTP_PORT="${PORT:-${HTTP_PORT:-8080}}"
export PORT="$HTTP_PORT"

# 构建产物检查：缺了就直接报错，不要起一个空壳进程
if [ ! -f packages/server/dist/main.js ]; then
  echo "[start] 缺少 packages/server/dist/main.js，请先执行 pnpm build" >&2
  exit 1
fi

if [ "$SKIP_MIGRATE" -eq 0 ]; then
  # pnpm workspace 布局下根目录不一定有 prisma bin，依次回退到 server 包内
  PRISMA_BIN="node_modules/.bin/prisma"
  [ -x "$PRISMA_BIN" ] || PRISMA_BIN="packages/server/node_modules/.bin/prisma"
  if [ ! -x "$PRISMA_BIN" ]; then
    echo "[start] 找不到 prisma CLI（根目录与 packages/server 均无），请先执行 pnpm install" >&2
    exit 1
  fi
  echo "[start] 应用数据库迁移（幂等）…（DATABASE_URL=$DATABASE_URL）"
  # migrate deploy 只应用未执行的迁移，不会生成新迁移，适合生产
  "$PRISMA_BIN" migrate deploy --schema packages/server/prisma/schema.prisma
fi

echo "[start] 启动服务，HTTP 端口 ${HTTP_PORT}${HTTPS_PORT:+（HTTPS ${HTTPS_PORT}）}"
exec node packages/server/dist/main.js
