#!/usr/bin/env bash
# =============================================================================
# 核心 engine 启动脚本（三层架构的数据面）。
#
# engine 是独立 Rust 进程，与管理后端（NestJS）并行运行：
#   - 数据面：接收客户端请求（ENGINE_LISTEN，默认 0.0.0.0:18080）
#   - 控制面：管理后端下发规则/配置、拉统计（ENGINE_CONTROL，默认 127.0.0.1:19090）
#
# 用法：
#   bash scripts/start-engine.sh              # 前台运行
#   bash scripts/start-engine.sh --daemon     # 后台运行（写 PID 到数据目录）
#   bash scripts/start-engine.sh --stop       # 停止后台 engine
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

BIN="packages/engine/target/release/rpplus-engine"
[ -f "$BIN" ] || BIN="packages/engine/target/debug/rpplus-engine"
if [ ! -x "$BIN" ]; then
  echo "[engine] 缺少 $BIN，请先执行 pnpm build:engine" >&2
  exit 1
fi

PID_FILE="${RP_ENGINE_PID:-data/engine.pid}"
mkdir -p "$(dirname "$PID_FILE")"

case "${1:-}" in
  --stop)
    if [ -f "$PID_FILE" ]; then
      pid="$(cat "$PID_FILE")"
      if kill -0 "$pid" 2>/dev/null; then kill "$pid" && echo "[engine] 已停止 pid=$pid"; fi
      rm -f "$PID_FILE"
    else
      echo "[engine] 未找到 PID 文件 $PID_FILE"
    fi
    exit 0
    ;;
  --daemon)
    export RUST_LOG="${RUST_LOG:-info}"
    nohup "$BIN" >> "${RP_ENGINE_LOG:-data/engine.log}" 2>&1 &
    echo $! > "$PID_FILE"
    echo "[engine] 后台启动 pid=$(cat "$PID_FILE")，日志 ${RP_ENGINE_LOG:-data/engine.log}"
    exit 0
    ;;
  ""|--foreground) ;;
  *) echo "[engine] 未知参数: $1" >&2; exit 2 ;;
esac

export RUST_LOG="${RUST_LOG:-info}"
echo "[engine] 前台启动：数据面 ${ENGINE_LISTEN:-0.0.0.0:18080}，控制面 ${ENGINE_CONTROL:-127.0.0.1:19090}"
exec "$BIN"
