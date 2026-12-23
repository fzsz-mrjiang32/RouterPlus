# neo-2.0.0-a15（pre-release）

- 日期：2026-12-21
- 版本：`neo-2.0.0-a15`，`versionCode = 215`
- 渠道：pre-release

## 1. 能力变化

**Pages（`pages.runtime`：retired → implemented）**

- 新增 `pages` 表（域名 → 目录 + SPA 开关）与 `/api/pages`、`/api/pages/{id}`；控制台新增「Pages」页与导航项。
- 数据面：`封禁 → Under Attack → 规则链 → Pages 静态文件`。只服务 GET / HEAD（其余 405），永远不列目录，
  目录请求只解析成 `index.html`，`spa = true` 时未知路径回落到 `<dir>/index.html`。
- 路径安全复用 `files::safe_rel` / `files::resolve` / `O_NOFOLLOW`：解码后的 `..`、绝对路径、符号链接一律拒绝。
- Page 命中时不再匹配站点，规则链只评估全局规则；停用后域名不再接手。
- TLS 不新增逻辑：Pages 域名复用现有 `certs` 表与 SNI。

**GeoIP（`geo.lookup`：新增，implemented）**

- **随包分发 DB-IP Lite（2026-12）**：`backend/geo/dbip-country-lite.mmdb` + `dbip-asn-lite.mmdb`，
  许可 CC BY 4.0，附 `NOTICE.md`（署名 + 官方 MD5/SHA1）与 `LICENSE-CC-BY-4.0.txt` 全文；
  控制台流量页内置 DB-IP 要求的回链署名。校验值与 DB-IP 官方下载页一致。
- 配置 `geoip_db` / `geoip_asn_db`（或 `RP_GEOIP_DB` / `RP_GEOIP_ASN_DB`）；留空时自动找随包库，库缺失只降级为 unknown。
- 环回 / 私网 / 链路本地 / CGNAT / ULA 不做判定；unknown 一律放行。
- 命中结果进内存缓存并异步写 `geo_cache`（TTL 7 天，后台清理）；unknown 不写库。
- 规则条件新增 `country` 与 `asn`（unknown 不命中）。
- `deploy.sh` / `update.sh` 会把 `geo/` 装到 `<prefix>/bin/geo/` 并写好配置。

**GeoIP 异步补询（`geo.remote`：新增，implemented，可选）**

- 配置 `geoip_lookup_url`（含 `{ip}` 占位符）才启用；不配就完全不联网。
- 本地库 unknown 时**只 spawn、不等待**：本次请求仍按 unknown 放行，补询结果只影响后续请求。
- 同 IP 去重、在途上限 32、超时 3 秒、失败即 unknown；环回与私网不补询。
- 数据源由部署方自备（RouterPlus 不内置任何在线地理服务）；响应体认 `country`/`country_code`/`countryCode`/`asn`/`asn_org`/`org`。

**爬虫评分（`bot.score`：新增，implemented）**

- `bot.rs::score(ua)` → 0–100，只用 UA 特征（扫描器 95 / 无头 80 / 通用客户端 70 / 空 UA 60 / 爬虫 40 / 未知 30 / 浏览器 10）。
- 写进流量摘要 `traffic_logs.bot_score`，流量列表与详情可见；规则条件新增 `bot_score`（命中条件：评分 ≥ 阈值）。
- 不做反向 DNS 与 ASN 猜测，不单独拦截。

**其他**

- `rule.conditions` 扩展到 7 种 kind；保存期对 `country` / `asn` / `bot_score` 做字段级校验（422）。
- 控制台静态资源的 Content-Type 改用与 Pages 共用的 `files::mime_for`，并修正 SPA 兜底时按请求路径给类型的问题。

**走查后修复（同一版本内）**

- **管理面完全收进控制台前缀**（#22）：对外端口不再挂任何管理面路由，除控制台前缀外一切路径都归数据面。
  管理面只在 `/_console/api/*`（及 `/_console/health`、`/_console/metrics`）与本地管理端口 `admin_listen` 上提供。
  ⚠️ 对外端口根路径的 `/api/*`、`/health`、`/metrics` 不再由 RouterPlus 应答——探活/监控请改指管理端口或控制台前缀。
- 流量详情显示规则名 / 站点名而不是只有 ID（#23）；匹配链改用纳秒耗时并带条件解释（#24、#19）。
- 数据面写库改用独立连接池 + 3 秒 acquire_timeout，控制面不再被拖死（#25）。
- Pages 列表带 `ready` 与「打开」入口，可绑定站点（#20、#26）。
- 新增 `GET /api/auth/session`（永远 200）与 `POST /api/geo/reload`（MMDB 热重载）（#27、#21）。
- 证据层新增 `traffic_detail.geo`：地理 unknown 显式标记 + 爬虫评分分项。

## 2. 迁移步骤

- `0013_pages`：新建 `pages` 表。
- `0014_geo_and_bot`：`traffic_logs` 追加 `country` / `asn` / `bot_score` 三列（带默认值，旧数据为空/0）；新建 `geo_cache` 表。
- `0015_waf_import_dedupe`：清理 `[WAF] ` 前缀的重复导入项（保留 id 最小的一条；用户自己的规则不动）。
- `0016_drop_waf_rules`：**删除 `waf_rules` 表**（数据面/API/界面早已不读它，回滚窗口已确认）。
- `0017_traffic_detail_geo`：`traffic_detail` 追加 `geo`（证据层的地理与评分分项）。
- `0018_pages_site_scope`：`pages` 追加 `site_id`（NULL = 全局）。
- 地理数据随包分发，无需额外步骤；`deploy.sh` / `update.sh` 自动安装。
- 想要更高精度：把 `geoip_db` / `geoip_asn_db` 指向自己的 MMDB。
- 删掉 `geo/` 或把两个路径置空：行为与 a14 完全一致（全部 unknown，地理条件不命中）。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

回到 a14。数据库回滚（按版本倒序）：

```bash
sqlite3 data/routerplus.db < backend/migrations/0018_pages_site_scope.down.sql
sqlite3 data/routerplus.db < backend/migrations/0017_traffic_detail_geo.down.sql
sqlite3 data/routerplus.db < backend/migrations/0016_drop_waf_rules.down.sql
sqlite3 data/routerplus.db < backend/migrations/0015_waf_import_dedupe.down.sql
sqlite3 data/routerplus.db < backend/migrations/0014_geo_and_bot.down.sql
sqlite3 data/routerplus.db < backend/migrations/0013_pages.down.sql
```

- `0016` 的 down 只重建**空**的 `waf_rules` 表，历史 WAF 数据不恢复（它已被 0012 导入成规则）。
- `0015` 的 down 不还原被去重删掉的重复行（内容相同，重新导入即可）。
- 回滚会丢掉 Pages 绑定与流量摘要里的国家 / ASN / 评分三列；`data/files` 与 `geo/` 下的文件不受影响。
- 注意 a14 的二进制不认识 `pages` / `geo_cache` 表，但也不会读它们——只要不跑上面的 down，库可以原样留着。

## 4. 已知问题

- 补询数据源由部署方自备：RouterPlus 不内置在线地理服务。启用 `geoip_lookup_url` 会把**公网**客户端 IP
  发给该数据源，请先确认隐私策略。
- DB-IP Lite 是精简库（覆盖与精度低于商业版），且每月更新一次；随包版本是 2026-12，需要更新时覆盖
  `backend/geo/` 两个文件并同步 `NOTICE.md` 的校验值。
- Pages 与站点同域名时 Page 优先，且只评估全局规则；站点作用域的规则对 Pages 域名不生效。
- Pages 不支持协议升级（405）、不支持 Range、不做目录列举与在线编辑。
- 前端交互测试从 4 个流程扩到 8 个文件 / 28 条断言，仍没有覆盖率门槛。
- 爬虫评分仍不做反向 DNS（没有可靠数据源，不制造假信号）；阈值是代码内常量，不可配置。
