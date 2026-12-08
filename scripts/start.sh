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
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_MIGRATE=0
for arg in "$@"; do
  case "$arg" in
    --skip-migrate) SKIP_MIGRATE=1 ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "[start] 未知参数: $arg" >&2
      exit 2
      ;;
  esac
done

# .env 在仓库根目录；服务端 src/env.ts 也会读，但迁移脚本是独立进程，这里先导出
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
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
  echo "[start] 应用数据库迁移（幂等）…"
  # migrate deploy 只应用未执行的迁移，不会生成新迁移，适合生产
  "$PRISMA_BIN" migrate deploy --schema packages/server/prisma/schema.prisma
fi

echo "[start] 启动服务，HTTP 端口 ${HTTP_PORT}${HTTPS_PORT:+（HTTPS ${HTTPS_PORT}）}"
exec node packages/server/dist/main.js
