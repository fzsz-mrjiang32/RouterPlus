# 规则语义（v0.3.0）

> 这份文档是规则行为的合同。改动语义 = 单独 PR + golden corpus diff + 本文更新 + release note 标注「行为变更」（契约 C3.5）。

## 1. 一条规则由什么组成

| 字段 | 含义 | 校验 |
| --- | --- | --- |
| `siteId` | 归属站点；`null` = 全局规则 | 站点必须存在（外键） |
| `matchMethod` | 请求方法；`*` 或空 = 任意 | 纯字母 token 或 `*` |
| `matchPath` | 路径前缀；空或 `*` = 任意路径 | 必须是 `/` 开头的绝对路径 |
| `action` | `block` / `redirect` / `mock` / `proxy` | 四选一 |
| `target` | redirect: 跳转地址；mock: 响应体；proxy: 上游 URL | 见 §4 |
| `status` | 动作使用的响应码 | 0–599 |
| `priority` | 排序主键，数值小的先匹配 | 0–1000000 |
| `enabled` | 关闭的规则不参与编译 | — |

## 2. 匹配范围

一次请求先做三层过滤，再做一次排序取第一条：

1. **站点范围**：规则的 `siteId` 为空（全局）或等于命中站点的 id。
2. **方法**：`*` / 空 表示任意，否则大小写不敏感比较。
3. **路径前缀**：空 / `*` 表示任意，否则 `path.starts_with(matchPath)`。

> 注意：当前只有「前缀」一种路径匹配；通配符（`/api/*/detail`）与正则**未实现**，也不会被解释成通配——`*` 只在整段字段值等于 `*` 时表示任意。

## 2.1 触发条件（`conditions`）

`conditions` 是 JSON 数组 `[{kind, value}]`，与站点 / 方法 / 路径是 **AND**；同一类型可以写多条（各自独立求值）。

| kind | 命中条件 | 保存期校验 |
| --- | --- | --- |
| `ip` | 客户端 IP 落在该 IP / CIDR 内 | 必须是合法 IP 或 CIDR |
| `path` | 请求路径包含该子串 | 非空 |
| `ua` | User-Agent 包含该子串（大小写不敏感） | 非空 |
| `query` | 查询串包含该子串（大小写不敏感） | 非空 |
| `country` | 请求国家等于该 ISO-3166 alpha-2 | 必须是两位字母 |
| `asn` | 请求 ASN 等于该号（`13335` 或 `AS13335`） | 必须是正整数 |
| `bot_score` | 爬虫评分 **≥** 该值 | 0–100 的整数 |

地理条件（`country` / `asn`）在 **unknown 时不命中**（放行）：查不到数据不应该变成拦截。
条件不满足时规则继续往下找，trace 里记 `skippedReason = "condition"`。详见 [GeoIP 与爬虫评分](geoip.md)。

## 3. 排序（全序，可解释）

```
priority 升序 → 路径前缀更长者优先 → id 升序
```

任何其他因素（站点、方法、创建时间）都**不参与排序**，只参与过滤。

| 场景 | 结果 |
| --- | --- |
| `priority` 不同 | 数值小者先执行，与路径长度无关 |
| `priority` 相同、前缀长度不同 | 前缀更长（更具体）者先执行 |
| 都相同 | `id` 小者先执行（结果稳定，不依赖插入顺序） |

`GET /api/admin/users` 的例子：

```yaml
- { id: 1, match_path: /api/admin, priority: 200, action: block }
- { id: 2, match_path: /api,       priority: 10,  action: mock }
```

命中 `id=2`（mock），因为 10 < 200。这正是 v0.3.0 相对 rewrite 早期实现的行为变更，见 [ADR 0002](adr/0002-rule-order-priority-first.md)。

## 4. 动作

| 动作 | 行为 | 默认状态码 | `target` |
| --- | --- | --- | --- |
| `block` | 直接返回 403 文案 | 403（`status` 不生效） | 忽略 |
| `redirect` | 返回 3xx + `Location` | `status` 在 300–399 用它，否则 302 | 空 → `/`；`/` 开头或 http(s) URL |
| `mock` | 直接返回 `target` 作为 body | `status` 在 200–599 用它，否则 200 | 响应体原文 |
| `proxy` | 改写上游为 `target` | — | http(s) URL；空 = 沿用站点上游 |

终止型动作只出现在动作链末尾——当前每条规则只有一个动作，因此天然满足「终止后不再变换」。

### 4.1 改写步骤链（`rewrite`，ADR 0006）

命中的规则可以带一条**有序改写链**，只对 `action = proxy` 生效：

- 请求步骤（`req.header` set/remove、`req.path` replacePrefix）在**缓存查找与回源之前**执行：
  改写后的路径参与缓存键与上游 URL，不会串缓存；
- 响应步骤（`resp.header` set/remove、`resp.status` set）在**回源返回后、写缓存与压缩之前**执行：
  缓存里存的就是改写后的响应；
- `block` / `redirect` / `mock`、Pages、协议升级、未匹配站点：不执行，trace 写明「跳过 + 原因」；
- 逐跳头与框架自管头（host / content-length / connection / x-compressed 等）保存期拒绝；
- `resp.body` 与 `req.query` 刻意不做（ADR 0006「刻意不做」清单）。

每一步的结果进匹配链 trace（`TraceStep.rewrite`），应用或跳过都有人话解释。

## 5. 保存期校验（C3.3）

以下配置在 `POST/PUT /api/rules` 时直接返回 **422**，`error.field` 指到字段，`error.code` 是稳定错误码：

| 条件 | field | code |
| --- | --- | --- |
| `action` 不在四种之内 | `action` | `invalid_action` |
| `matchMethod` 不是纯字母 token | `matchMethod` | `invalid_method` |
| `matchPath` 非空、非 `*`、又不以 `/` 开头 | `matchPath` | `invalid_path` |
| `status` 越界 | `status` | `invalid_status` |
| `priority` 越界 | `priority` | `invalid_priority` |
| `redirect` 目标既不是站内路径也不是 http(s) URL | `target` | `invalid_target` |
| `proxy` 目标不是 http(s) URL | `target` | `invalid_target` |
| `mock` 的 `status` 不在 200–599（且非 0） | `status` | `invalid_status` |
| `rewrite` 步骤非法：未知 target/op、受保护头、value 越界、`req.path` 缺路径前缀 | `rewrite` | `invalid_rewrite` |

运行期不再「静默丢弃」规则：`RuleSet::compile` 里的 `filter_map` 只用于防御历史数据，新写入的数据必须通过上述校验。

## 6. 可观测性缺口（登记在 waiver）

契约 C3.4 要求每次匹配产出 `trace: [{ruleId, matched, skippedReason, executed, durationUs}]`。当前实现只记录请求级字段（`traffic_logs`），**没有 `ruleId` 与跳过原因**，因此还不能回答「为什么没命中」。这条债登记在 [waivers/0002](../waivers/0002-trace.md)，到期版本 0.4.0。

## 变更记录

| 版本 | 变更 |
| --- | --- |
| 0.4.0 | 新增改写步骤链（ADR 0006，#17）：req.header / req.path / resp.header / resp.status |
| 0.3.0 | 排序改为 priority 优先（ADR 0002）；新增保存期校验与字段级 422 |
| 0.2.0 | 首版：四种终止动作 + 前缀匹配 |