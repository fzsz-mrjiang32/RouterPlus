# RouterPlus Rust 后端（五进程）

- 架构说明与设计取舍：[`docs/rust-rewrite.md`](../docs/rust-rewrite.md)
- 进程：`rp-bootstrap`（编排）/ `rp-sqlite`（唯一写库）/ `rp-engine`（数据面）/ `rp-panel`（控制面 REST）/ `rp-static`（前端产物）
- 生产入口是仓库根的 `scripts/start.sh`（解析 `.env`、生成 `data/rp.runtime.json` 后 `exec rp-bootstrap run`），本目录的 `rp.json` 只用于手工/调试启动

## 快速开始

```bash
cd rust
cargo build --release

cp rp.example.json rp.json
# 首次启动会自动生成管理员口令到 {data_dir}/admin-password，或用 RP_ADMIN_PASSWORD 指定
./target/release/rp-bootstrap run
```

> 用 `rp.json` 手工启动时面板直接监听 `panel.listen`（默认 `127.0.0.1:8081`）；用 `scripts/start.sh` 启动时面板与静态只绑环回，控制台统一走引擎的 `/_console` 前缀反代。

默认端口：

| 进程 | 监听 | 说明 |
|---|---|---|
| engine | `0.0.0.0:8080` | 代理数据面（明文 HTTP） |
| engine | `0.0.0.0:8443` | TLS 终止入口（`engine.https_listen`，留空则关闭；示例配置默认开启） |
| engine 管理面 | `127.0.0.1:9090` | `/health` `/metrics` `/bans` `/status` |
| panel | `127.0.0.1:8081` | `/api/*`，非 `/api` 反代到静态服务 |
| static | `127.0.0.1:8083` | 前端产物 |
| sqlite | `run/sqlite.sock` | Unix socket RPC |

## 测试

```bash
cargo test --workspace        # 72 项单测/集成测试
bash scripts/e2e.sh debug     # 起整套五进程 + 模拟上游的端到端冒烟（12 步断言，含 GraphQL 兼容层）
```

## 常用接口（panel）

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:8081/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"<口令>"}' | jq -r .token)

# 一键封禁单 IP
curl -s -X POST http://127.0.0.1:8081/api/bans -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"target":"1.2.3.4","reason":"扫描","ttl_secs":3600}'

# IP 段快捷封禁（/24）
curl -s -X POST http://127.0.0.1:8081/api/bans -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"target":"1.2.3.4","prefix":24}'

# 解封 / 查询 / 概览
curl -s -X DELETE "http://127.0.0.1:8081/api/bans?target=1.2.3.4" -H "Authorization: Bearer $TOKEN"
curl -s "http://127.0.0.1:8081/api/bans/check?ip=1.2.3.4" -H "Authorization: Bearer $TOKEN"
curl -s "http://127.0.0.1:8081/api/stats/overview?minutes=60" -H "Authorization: Bearer $TOKEN"
curl -s "http://127.0.0.1:8081/api/stats/logs?minutes=60&limit=50" -H "Authorization: Bearer $TOKEN"

# 证书（TLS 终止）：生成自签 / 上传 PEM / 列表 / 删除
curl -s -X POST http://127.0.0.1:8081/api/certs -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"domain":"example.com","altNames":["www.example.com"],"days":90}'
curl -s -X POST http://127.0.0.1:8081/api/certs/upload -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d "{\"certPem\":\"<PEM>\",\"keyPem\":\"<PEM>\"}"
curl -s http://127.0.0.1:8081/api/certs -H "Authorization: Bearer $TOKEN"        # 列表不含私钥
curl -s -X DELETE "http://127.0.0.1:8081/api/certs?id=<id>" -H "Authorization: Bearer $TOKEN"
```

`POST /graphql` 是控制台兼容入口：前端现有 GraphQL 请求可直接打到 Rust 面板。

更多端点：`/api/whitelist`、`/api/sites`、`/api/rules`、`/api/waf`、`/api/audit`、`/api/engine/status`、`/api/health`。
证书写入后引擎通过 `config.changed` 事件热加载，下一次 TLS 握手即生效；HTTPS 入口需在配置里设置
`engine.https_listen`（或用环境变量 `RP_HTTPS_LISTEN`），未配置时不监听 TLS。
