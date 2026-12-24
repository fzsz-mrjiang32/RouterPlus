# ADR 0006：规则改写步骤链（rule.rewrite.steps）

状态：implemented（2026-12-24，issue #17）

## 背景与问题

rewrite 版只有四种终止动作（block / redirect / mock / proxy），旧实现的「改写步骤链」被裁掉并标记
`retired`。需求回归：把请求头/路径与响应头/状态的改写做回来，但**不把旧实现的复杂度一起带回来**。

## 决策

### 1. 模型：一条 JSON 字段，不做新表

`rules` 表追加一列 `rewrite TEXT NOT NULL DEFAULT '[]'`（迁移 0019，append-only，带 down）。
内容是有序步骤数组，**按数组顺序执行**；规则优先级决定哪条规则命中，命中的规则的步骤才执行。

```json
[
  { "target": "req.header",  "op": "set",           "name": "x-auth-user", "value": "alice" },
  { "target": "req.header",  "op": "remove",        "name": "cookie" },
  { "target": "req.path",    "op": "replacePrefix", "value": "/v2" },
  { "target": "resp.header", "op": "remove",        "name": "server" },
  { "target": "resp.status", "op": "set",           "value": "503" }
]
```

### 2. 支持的目标（刻意最小集）

| target | op | 说明 |
| --- | --- | --- |
| `req.header` | `set` / `remove` | 回源前改请求头 |
| `req.path` | `replacePrefix` | 把规则的 `match_path` 前缀换成 `value`（反代最常见需求） |
| `resp.header` | `set` / `remove` | 回源后改响应头 |
| `resp.status` | `set` | 覆盖响应状态码（100–599） |

**刻意不做**（防止半吊子实现变成坑）：

- `resp.body` 改写：响应体可能是流式/压缩/分块的，改写要处理 Content-Length、编码协商与缓存一致性，
  收益小风险大。等真实需求出现再单独 ADR。
- `req.query` 改写：与 `replacePrefix` 组合时转义/重编码规则分歧多，没有真实需求前不猜。
- 变量替换 / 捕获组：`replacePrefix` 只做整段前缀替换，不引入模板语言。

### 3. 执行时机与终止动作的关系

- 改写**只对 `action = proxy` 的规则生效**（block/redirect/mock 不回源，改写无意义）。
  保存期不禁止其他动作配步骤（规则动作常被来回切换），但运行期 trace 会写明「跳过：动作不回源」。
- 请求步骤在**规则命中之后、缓存查找与回源之前**执行：改写后的路径参与缓存键与上游 URL，
  保证 `/api → /v2` 改写后不会读到 `/api` 的缓存。
- 响应步骤在**回源返回后、写缓存与压缩之前**执行：缓存里存的是改写后的响应，缓存命中与回源表现一致。
- Pages / 协议升级 / 未匹配站点：不执行改写，trace 写明原因。
- 流量摘要与证据层的 `path` 记录**客户端原始路径**；改写结果看匹配链 note（例：
  `req.path /api → /v2`）。

### 4. 受保护的头（保存期 422）

逐跳头与框架自管头一律不许 set/remove：

- 请求侧：`host`、`content-length`、`connection`、`keep-alive`、`transfer-encoding`、
  `upgrade`、`te`、`trailer`、`proxy-*`
- 响应侧：`content-length`、`transfer-encoding`、`connection`、`keep-alive`、`te`、`trailer`、
  `x-compressed`（内部压缩标记）

`authorization` / `cookie` 允许 remove（把凭据挡在内网侧是反代的正当用途）。

### 5. 保存期校验（422，field=rewrite）

- 必须是 JSON 数组，最多 20 步；未知 target / op 一律拒绝；
- `req.header` / `resp.header` 的 `name` 必须是合法头名（RFC 7230 token，≤ 128 字符），
  `set` 的 `value` ≤ 4096 字符且不含 CR/LF；
- `req.path.replacePrefix` 的 `value` 必须以 `/` 开头，且规则的 `match_path` 必须非空、非 `*`
  （没有前缀就没有「替换前缀」可言）；
- `resp.status` 的 `value` 必须是 100–599 的整数。

### 6. Trace

命中的规则在匹配链 trace 里追加每一步的结果 note：应用（`req.path /api → /v2`、
`req.header x-a = b`）、跳过（`动作 block 不回源`、`Pages 接管`、`协议升级不执行改写`）。
改写永不静默失败：要么生效要么给出原因。

## 后果

- `rule.rewrite.steps` 从 retired 转为 implemented（e2e：`rewrite_steps_request_and_response`）。
- 数据面热路径只多一次数组遍历与若干次哈希表操作；无锁、无网络依赖。
- 旧实现（rewrite 版）的步骤模型不迁移：那是 retired 历史，不是兼容负担。
