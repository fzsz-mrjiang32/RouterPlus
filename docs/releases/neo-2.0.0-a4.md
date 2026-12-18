# neo-2.0.0-a4（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a4`，`versionCode = 204`
- 渠道：pre-release
- 形态：单二进制 `rp` + 预编译 `dist/` + `deploy.sh` / `update.sh`

## 1. 能力变化

**新增**

- `traffic.trace`（implemented）：每条流量摘要补齐六个字段——入口地址（`proxy_addr`）、TLS 版本（`tls_version`）、缓存状态（`cache_status` = hit / miss / bypass）、边缘压缩算法（`compressed`）、回源耗时（`upstream_ms`）、追踪号（`trace_id`）。一条记录即可回答「谁进来 → 经过谁 → 去哪 → 怎么回」。
- 每个请求回写 `x-trace-id` 响应头（12 位十六进制），出问题时报一个号就能在流量页反查到摘要与证据。
- 流量页：手机车票卡显示 HIT/MISS、压缩算法、回源耗时与追踪号；桌面表格新增「缓存」列；详情概要补入口地址、TLS、缓存/压缩、回源耗时、追踪号。

**行为变更**

- TLS 监听不再使用 `axum-server` 封装，改为 `tokio-rustls` + hyper 自己接连接：只为拿到协商出的 TLS 版本。HTTP/1.1 与 h2 协商行为不变，SNI 证书热更新不变。
- `GET /api/traffic/logs` 与 `/api/traffic/{id}/detail` 的响应多出上述字段（OpenAPI 已同步）。

## 2. 迁移步骤

1. 启动时自动执行 `0006_traffic_trace`：给 `traffic_logs` 追加 6 列 + `trace_id` 索引，不改动既有列。
2. 旧数据读出来是 `proxy_addr=''`、`cache_status='bypass'`、`upstream_ms=0`、`trace_id=''`，前端按「未知 / 未回源」展示，不需要回填。
3. 升级后建议确认一次：随便访问一个站点，响应头带上 `x-trace-id`，流量页按该号能查到对应记录。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

- 二进制与 `dist/` 回到 a3；新列留在库里，旧版本按自己的列清单查询，**忽略即可**。
- 若回滚后仍要保留追踪能力，需重新升级到 a4；数据不丢。
- 回滚前如不放心，`tar` 一份 `<prefix>/data/`。

## 4. 已知问题

- `upstream_ms = 0` 有两种含义：缓存命中/被拦截（没有回源）或回源在 1 ms 内完成。要区分请看 `cache_status` 与 `blocked`。
- WebSocket 会话只记录入口地址与追踪号：隧道没有响应体，缓存 / 压缩字段不适用。
- 没有 down 迁移（waiver 0001，2027-06-30 到期）：回滚靠整包。
- 只发布 `linux-x86_64`；控制面默认只绑本机。
