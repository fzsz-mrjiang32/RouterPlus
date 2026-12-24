# GeoIP 与爬虫评分

设计见 [ADR 0004](adr/0004-rule-conditions-geo.md)。两者都**只做条件与展示，不单独拦截**。

## 1. GeoIP

### 随包数据

`backend/geo/` 随仓库与发布包分发两个 **DB-IP Lite**（2026-12）MMDB：

| 文件 | 内容 | 大小 |
| --- | --- | --- |
| `dbip-country-lite.mmdb` | 国家（ISO-3166 alpha-2） | 8.0 MB |
| `dbip-asn-lite.mmdb` | AS 号 + 组织 | 9.3 MB |

许可为 **CC BY 4.0**，署名与校验值见 `backend/geo/NOTICE.md`，许可全文见 `backend/geo/LICENSE-CC-BY-4.0.txt`。
**控制台流量页已内置 DB-IP 要求的回链署名**；二次分发时必须保留 NOTICE 与许可文件。

`deploy.sh` 会把 `geo/` 装到 `<prefix>/bin/geo/`（与 `rp` 同级），并在生成的 `rp.toml` 里写好两个路径。

### 配置

```toml
# rp.toml；也可用 RP_GEOIP_DB / RP_GEOIP_ASN_DB
geoip_db     = "/opt/routerplus/bin/geo/dbip-country-lite.mmdb"
geoip_asn_db = "/opt/routerplus/bin/geo/dbip-asn-lite.mmdb"
```

- 留空时按顺序找随包库：`<可执行文件同级>/geo/` → `./geo/` → `./backend/geo/`。
- 两个库都是可选的：路径为空、文件不存在或打不开时**只降级为 unknown**，进程照常启动，并打一条告警。
- 读取的是标准 MaxMind DB 格式，DB-IP Lite 与 GeoLite2 都能用；换成自己的库只需改这两个路径。

### 语义

| 情况 | 结果 |
| --- | --- |
| 库命中 | `country` = ISO-3166 alpha-2（大写），`asn` = 自治系统号 |
| 库缺失 / 未命中 | `country = ""`、`asn = 0`，即 **unknown** |
| 环回 / 私网 / 链路本地 / CGNAT / ULA | 不做判定，直接 unknown |

unknown 一律**放行**：地理条件在 unknown 时不命中，规则继续往下走。这条是刻意的——
「查不到」永远不应该变成「被拦」。控制台与管理面请求本身不经过数据面，也不会被地理判定。

### 可选的异步补询数据源

```toml
# 含 {ip} 占位符；留空 = 只查本地库，不联网
geoip_lookup_url = "https://your-geo-service.example/lookup/{ip}"
```

本地库查不到（unknown）时，投递一次**异步**补询：

- 数据面**不等待**：本次请求仍按 unknown 放行，补询只影响后续请求；
- 同一个 IP 同时只查一次，在途上限 32 个，超时 3 秒；失败一律当 unknown；
- 环回 / 私网地址不补询（不把内网地址发给第三方）；
- 响应体只要是 JSON，认这些字段：`country` / `country_code` / `countryCode`（两位国家码）、
  `asn`、`asn_org` / `org`；国家码不合法就整条丢弃；
- 命中结果写回内存缓存与 `geo_cache`（`source = 'remote'`），下一次请求立刻可用。

不配 `geoip_lookup_url` 时完全不联网。

### 热重载

换了 MMDB 文件之后不用重启：`POST /api/geo/reload`（需要登录）会重新打开两个库、整块替换解析器快照，
并从 `geo_cache` 重新热身。库打不开时只降级为 unknown，不影响服务。

### 缓存

- 命中结果先进内存表，再异步写 `geo_cache`（`ip` 主键，TTL 7 天）；启动时把库里的行灌回内存。
- **unknown 不写库**：避免把「暂时查不到」固化成事实。
- 后台维护任务每 30 秒清理一次过期行。

## 2. 爬虫评分

`bot.rs::score(ua)` → 0–100，越高越像自动化。只用 UA 特征打分：

| 特征 | 默认分数（runtime 可配置） |
| --- | --- |
| 扫描器 / 攻击工具（sqlmap、nikto、nmap、nuclei…） | 95 |
| 无头浏览器 / 自动化框架（HeadlessChrome、Puppeteer、Selenium…） | 80 |
| 通用 HTTP 客户端（curl、wget、python-requests、Go-http-client…） | 70 |
| 空 UA | 60 |
| 搜索引擎 / 社交预览爬虫（Googlebot、Bingbot、Slackbot…） | 40 |
| 认不出来的 UA | 30 |
| 浏览器（`Mozilla/5.0` + Chrome/Firefox/Safari/Edge） | 10 |

**档位可配置（#19）**：这七个分数是各类 UA 的评分档位，进 runtime 设置
（`botScoreEmpty` / `botScoreScanner` / `botScoreHeadless` / `botScoreClient` /
`botScoreCrawler` / `botScoreBrowser` / `botScoreUnknown`，0–100，保存期校验，
见 `docs/settings.md`）。保存即生效：改档位就能让同一条 `bot_score` 规则对同一个请求翻转判定。

不做反向 DNS、不猜 ASN 归属：没有可靠数据源就不给分，宁可少判也不制造假信号。

评分写进流量摘要（`traffic_logs.bot_score`），在流量列表与详情里展示。

**分项进证据层**：`traffic_detail.geo` 是一段 JSON，除了国家 / ASN / unknown 标记，还带
`botComponents: [{label, score}]`（例如「扫描器 / 攻击工具 95」），详情里能看到「为什么是这个分」。

**匹配链会解释条件**：条件不满足时，trace 的每一步除了 `skippedReason: "condition"`，还带一句
`note`（例如 `bot_score 10 < 阈值 90`、`country unknown（放行），条件要求 CN`），
并且每步耗时用纳秒（`durationNs`），不再出现「全是 0 µs」。

## 3. 作为规则条件

`conditions` 新增三种 `kind`（与既有 ip / path / ua / query 一样 AND 求值）：

| kind | value | 命中条件 | unknown |
| --- | --- | --- | --- |
| `country` | ISO 两位国家码 | 请求国家等于它（大小写不敏感） | 不命中 |
| `asn` | `13335` 或 `AS13335` | 请求 ASN 等于它 | 不命中 |
| `bot_score` | 0–100 的整数 | 请求评分 **≥** 该值 | 总会算出评分 |

保存期校验：国家码必须是两位字母、ASN 必须是正整数、评分必须在 0–100，越界一律 422。

## 4. 已知边界

- 补询数据源由部署方自备：RouterPlus 不内置任何第三方在线地理服务，也不替你选数据源。
- 补询会把**公网**客户端 IP 发给配置的数据源；用之前请确认这符合你的隐私策略。
- ASN 只来自 `geoip_asn_db`；没有该库时所有 `asn` 条件都不命中。
- DB-IP Lite 是精简库（覆盖与精度低于商业版）；需要更高精度时换成自己的 MMDB 或商业数据。
