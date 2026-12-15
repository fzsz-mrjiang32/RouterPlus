#!/usr/bin/env bash
# =============================================================================
# 唯一启动入口：Rust 五进程架构（rp-bootstrap 编排 sqlite/engine/panel/static）。
#
# 端口与拓扑：
#   - 数据面引擎（rp-engine）监听对外 HTTP_PORT（默认 8080），TLS 监听 HTTPS_PORT（默认 8443）；
#   - 控制台（rp-panel）与静态服务（rp-static）只监听 127.0.0.1 的高位端口，
#     由引擎按控制台前缀（CONSOLE_PATH，默认 /_console）统一反向代理：
#       /_console/api|auth|graphql|... → rp-panel
#       /_console/assets|...           → rp-static
#   - 管理/指标面仅 127.0.0.1。
#
# 用法：
#   bash scripts/start.sh                 # 生成运行配置并 exec rp-bootstrap
#   bash scripts/start.sh --print-db-url  # 只打印解析到的旧库路径（排障）
#   bash scripts/start.sh --skip-migrate  # 兼容旧调用（Rust 侧自迁移，参数无副作用）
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
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "[start] 未知参数: $arg" >&2
      exit 2
      ;;
  esac
done

# .env 在仓库根目录：提供 ADMIN_PASSWORD / HTTP_PORT / HTTPS_PORT / CONSOLE_PATH 等
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env || echo "[start] 警告：.env 有无法解析的行，已跳过" >&2
  set +a
fi

# shellcheck source=scripts/lib/env.sh
. scripts/lib/env.sh

# 旧 Prisma 库定位：相对路径按旧约定以 packages/server/prisma 为基准，再回退仓库根/新数据目录
DB_URL="${DATABASE_URL:-}"
if [ -z "$DB_URL" ]; then
  DB_URL="$(rp_resolve_db_url "$PWD" 2>/dev/null || true)"
fi
[ -n "$DB_URL" ] || DB_URL="file:./data/rpplus.db"
LEGACY_DB="${DB_URL#file:}"
case "$LEGACY_DB" in
  /*) ;;
  *)
    REL="${LEGACY_DB#./}"
    if [ -f "$PWD/packages/server/prisma/$REL" ]; then
      LEGACY_DB="$PWD/packages/server/prisma/$REL"
    elif [ -f "$PWD/$REL" ]; then
      LEGACY_DB="$PWD/$REL"
    else
      LEGACY_DB="$PWD/$REL"
    fi
    ;;
esac

if [ "$PRINT_DB_URL" = 1 ]; then
  printf '%s\n' "$LEGACY_DB"
  exit 0
fi

# 二进制目录：默认 release；开发环境允许退回 debug
BIN_DIR="${RP_BIN_DIR:-$PWD/rust/target/release}"
if [ ! -x "$BIN_DIR/rp-bootstrap" ] && [ -z "${RP_BIN_DIR:-}" ] && [ -x "$PWD/rust/target/debug/rp-bootstrap" ]; then
  BIN_DIR="$PWD/rust/target/debug"
fi
for bin in rp-bootstrap rp-sqlite rp-engine rp-panel rp-static; do
  [ -x "$BIN_DIR/$bin" ] || {
    echo "[start] 缺少 $BIN_DIR/$bin，请先执行 cd rust && cargo build --release" >&2
    exit 1
  }
done

# 端口：平台注入 PORT 优先，其次 HTTP_PORT，默认 8080。
# 引擎占对外端口；面板/静态/管理面顺延 +1/+2/+3 且只绑环回。
HTTP_PORT="${PORT:-${HTTP_PORT:-8080}}"
HTTPS_PORT="${HTTPS_PORT:-8443}"
if [ "${TLS_ENABLED:-1}" = "0" ]; then
  TLS_LISTEN=""
else
  TLS_LISTEN="0.0.0.0:$HTTPS_PORT"
fi
PANEL_PORT=$((HTTP_PORT + 1))
STATIC_PORT=$((HTTP_PORT + 2))
ADMIN_PORT=$((HTTP_PORT + 3))

DATA_DIR="${RP_DATA_DIR:-$PWD/data}"
RUN_DIR="${RP_RUN_DIR:-$PWD/run}"
mkdir -p "$DATA_DIR" "$RUN_DIR"

CFG="${RP_CONFIG:-$DATA_DIR/rp.runtime.json}"
if [ -z "${RP_CONFIG:-}" ]; then
  python3 - "$CFG" "$DATA_DIR" "$RUN_DIR" "$HTTP_PORT" "$TLS_LISTEN" "$PANEL_PORT" "$STATIC_PORT" "$ADMIN_PORT" "$LEGACY_DB" "${CONSOLE_PATH:-${RP_CONSOLE_PATH:-/_console}}" <<'PY'
import json, sys
path, data, run, http_port, tls, panel, static, admin, legacy, console = sys.argv[1:]
cfg = {
    "data_dir": data,
    "run_dir": run,
    "log_level": "info",
    "engine": {
        "listen": f"0.0.0.0:{http_port}",
        "https_listen": tls,
        "admin_listen": f"127.0.0.1:{admin}",
        "max_connections": 8192,
        "max_connections_per_ip": 128,
    },
    "panel": {
        "listen": f"127.0.0.1:{panel}",
        "admin_password": "",
        "static_upstream": f"http://127.0.0.1:{static}",
        "console_path": console,
    },
    "static_service": {"listen": f"127.0.0.1:{static}", "root": "packages/web/dist"},
    "sqlite": {"legacy_db_path": legacy, "traffic_log_retention_days": 7},
    "ban": {"kernel_enabled": True},
}
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
PY
fi

# 显式口令：ADMIN_PASSWORD / RP_ADMIN_PASSWORD 优先写入配置；留空则由面板生成到 data/admin-password
ADMIN_PW="${RP_ADMIN_PASSWORD:-${ADMIN_PASSWORD:-}}"
if [ -n "$ADMIN_PW" ]; then
  python3 - "$CFG" "$ADMIN_PW" <<'PY'
import json, sys
p, pwd = sys.argv[1:]
d = json.load(open(p)); d.setdefault("panel", {})["admin_password"] = pwd
json.dump(d, open(p, "w"), indent=2)
PY
fi

CONSOLE_SHOW="${CONSOLE_PATH:-${RP_CONSOLE_PATH:-/_console}}"
echo "[start] 控制台 http://0.0.0.0:$HTTP_PORT$CONSOLE_SHOW/  （引擎 :$HTTP_PORT，TLS ${TLS_LISTEN:-关闭}，面板/静态仅本机，配置 $CFG）"
exec env RP_CONFIG="$CFG" "$BIN_DIR/rp-bootstrap" run
