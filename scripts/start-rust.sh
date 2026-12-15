#!/usr/bin/env bash
# =============================================================================
# Rust 五进程后端启动入口（控制台默认入口）。
#
# 与旧 scripts/start.sh 的差异：
#   - 单端口：面板监听 HTTP_PORT（默认 8080），静态资源与 /graphql 都走面板；
#   - 数据：优先复用 DATABASE_URL 指向的旧 Prisma 库（首次启动自动导入）；
#   - 回退：RP_USE_LEGACY=1 时仍可启动旧 NestJS 单进程。
#
# 前置：先执行 `cd rust && cargo build --release`（CI/部署脚本已包含）。
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "${RP_USE_LEGACY:-0}" = "1" ]; then
  exec bash scripts/start.sh "$@"
fi

HTTP_PORT="${PORT:-${HTTP_PORT:-8080}}"
BIN_DIR="rust/target/release"
for bin in rp-bootstrap rp-sqlite rp-engine rp-panel rp-static; do
  [ -x "$BIN_DIR/$bin" ] || { echo "[start-rust] 缺少 $BIN_DIR/$bin，请先 cd rust && cargo build --release" >&2; exit 1; }
done

# 旧库路径：DATABASE_URL=file:./data/rpplus.db（或绝对路径）
DB_URL="${DATABASE_URL:-file:./data/rpplus.db}"
LEGACY_DB="${DB_URL#file:}"
case "$LEGACY_DB" in
  /*) ;;
  *) LEGACY_DB="$PWD/${LEGACY_DB#./}" ;;
esac

DATA_DIR="${RP_DATA_DIR:-$PWD/data}"
RUN_DIR="${RP_RUN_DIR:-$PWD/run}"
mkdir -p "$DATA_DIR" "$RUN_DIR"

# 端口占用处理：HTTP_PORT 给面板，引擎数据面顺延 +1，TLS +2，其他本地端口 +3/+4
PANEL_PORT="$HTTP_PORT"
ENGINE_PORT=$((HTTP_PORT + 1))
TLS_PORT=$((HTTP_PORT + 2))
ADMIN_PORT=$((HTTP_PORT + 3))
STATIC_PORT=$((HTTP_PORT + 4))

CFG="$DATA_DIR/rp.runtime.json"
python3 - "$CFG" "$DATA_DIR" "$RUN_DIR" "$PANEL_PORT" "$ENGINE_PORT" "$TLS_PORT" "$ADMIN_PORT" "$STATIC_PORT" "$LEGACY_DB" <<'PY'
import json, sys
path, data, run, panel, engine, tls, admin, static, legacy = sys.argv[1:]
cfg = {
    "data_dir": data,
    "run_dir": run,
    "log_level": "info",
    "engine": {
        "listen": f"0.0.0.0:{engine}",
        "https_listen": f"0.0.0.0:{tls}",
        "admin_listen": f"127.0.0.1:{admin}",
        "max_connections": 8192,
        "max_connections_per_ip": 128,
    },
    "panel": {
        "listen": f"0.0.0.0:{panel}",
        "admin_password": "",  # 第一次启动由 bootstrap 生成并写到 {data_dir}/admin-password
        "static_upstream": f"http://127.0.0.1:{static}",
    },
    "static_service": {"listen": f"127.0.0.1:{static}", "root": "packages/web/dist"},
    "sqlite": {"legacy_db_path": legacy, "traffic_log_retention_days": 7},
    "ban": {"kernel_enabled": True},
}
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
PY

if [ -n "${ADMIN_PASSWORD:-}" ]; then
  python3 - "$CFG" "$ADMIN_PASSWORD" <<'PY'
import json, sys
p, pwd = sys.argv[1:]
d = json.load(open(p)); d["panel"]["admin_password"] = pwd
json.dump(d, open(p, "w"), indent=2)
PY
fi

echo "[start-rust] 面板 :$PANEL_PORT，引擎 :$ENGINE_PORT，TLS :$TLS_PORT（配置 $CFG）"
exec env RP_CONFIG="$CFG" "$BIN_DIR/rp-bootstrap" run
