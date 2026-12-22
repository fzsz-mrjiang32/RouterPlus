# 0004. 规则条件化（吸收 WAF）、GeoIP 与爬虫评分
- 状态：已实施（a12：规则条件；a15：本地 GeoIP + 随包 DB-IP Lite + 可选异步补询 + 爬虫评分）
- 日期：2026-12-18
- 相关条款：C2.5（破坏性模型变更需 ADR）、C3.2（动作分类）、C6.1（证据分层）、C9.4（minor 边界）

## 背景

现状有两套匹配模型：

- 规则（`rules`）：method + path 前缀，动作 block/redirect/mock/proxy；
- WAF（`waf_rules`）：ip / path / ua / query 子串，动作固定 block，独立页面与能力。

两者在数据面是串行两道闸门（规则 → WAF），语义重叠但模型不同，界面也要维护两套表单。
用户要求「WAF 实质是特殊规则，删去 WAF 专属页面，改为带触发条件的规则」。

同时需要 GeoIP（首轮本地库、异步联网补询）与爬虫评分，用于条件与流量展示。

## 决策（提议）

1. **规则条件化（已实施）**：规则增加 `conditions`（JSON 数组，append-only 迁移），条件类型：
   `method` / `path` / `ip` / `ua` / `query` / `country` / `asn` / `bot_score`。
   条件之间是 AND；同一类型可多条（OR）。WAF 规则迁移为 `action=block` + 对应 condition。
2. **界面合并（已实施）**：删除 WAF 页面、导航与 API；规则列表增加条件列与编辑器；
   `waf.*` 标记 retired，replacement = `rule.conditions`；`0012` 自动导入旧规则。
3. **GeoIP**：
   - 本地：启动时加载用户提供的 MMDB（配置 `geoip_db`），查询纯内存；
   - 未命中或库缺失：返回 `unknown`，并投递异步补询任务（外部 HTTP），结果写 `geo_cache` 表（TTL 7 天）；
   - 地理条件（country/asn）只对带 `geo` 条件且命中缓存/本地库的请求生效；unknown 不拦截；
   - Geo 查询本身在 WAF 之前完成，且控制台/API 与环回 IP 不做地理判定（避免把自己锁在门外）。
4. **爬虫评分**：UA 特征 + 反向 DNS/ASN 信息计算 0–100 分，存进摘要（`bot_score`），
   仅作为条件与展示，不单独拦截。

## 备选方案

- 保留 WAF 表与页面，只加条件到规则：界面仍两套，用户明确反对。
- 把 WAF 规则直接删掉：会丢现有拦截配置，违反 M3（可回滚）。
- 只做 GeoIP 展示不做条件：无法满足「地理位置豁免/拦截」的需求。

## 后果

- 正面：一套条件模型、一套界面；WAF 能力收敛为规则能力；迁移可回滚（保留 `waf_rules` 表只读）。
- 负面：规则表新增 JSON 条件列；条件求值需要 golden corpus 与性能基准；Geo 外部补询涉及第三方依赖与隐私说明。
- 回滚：保留 `waf_rules` 表与旧路由一个版本；`conditions` 为空时等价于旧行为。

## 分步计划

1. 迁移 `0011_rule_conditions`：add `conditions TEXT NOT NULL DEFAULT '[]'`；把 `waf_rules` 逐条导入为 block 规则（报告成功/跳过）。
2. 数据面：条件编译与求值（golden corpus），trace 里记录每个条件的结果。
3. 界面：规则表单条件编辑器；删除 WAF 页面/导航；能力登记调整。
4. Geo：`geoip_db` 配置 + 本地查询 + `geo_cache` + 异步补询；控制台/环回豁免。
   ✅ a15：随包 DB-IP Lite（CC BY 4.0）、本地查询与缓存、可选异步补询（`geoip_lookup_url`，数据源由部署方自备）。
5. Bot score：计算与展示，接入条件。✅ a15（只用 UA 特征，不做反向 DNS / ASN 猜测）
