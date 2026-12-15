#!/usr/bin/env bash
# 兼容入口：旧部署/文档指向 scripts/start-rust.sh，现已统一收敛到 scripts/start.sh。
set -euo pipefail
cd "$(dirname "$0")/.."
exec bash scripts/start.sh "$@"
