# 设置与运行期参数

设置分两类，读同一个 `GET /api/settings`，写同一个 `PUT /api/settings`：

| 类别 | 存放 | 生效方式 | 例子 |
| --- | --- | --- | --- |
| 界面偏好 `ui` | `settings` 表（键 `all`，整个 JSON 对象） | 保存后前端即时应用，换设备登录后仍一样 | 主色、圆角、按钮尺寸 |
| 运行期参数 `runtime` | `runtime_cfg` 表（一行一个字段，带 `updated_at`） | **保存即生效**，下一次请求就按新值走；重启从库里读回 | 证据采集上限、缓存容量、环回放行、登录限速 |

`rp.toml` / 环境变量只提供**首次启动的默认值**：库里一旦有值，就以库为准。这解决了「配置在文件里、设置页改了不生效」的老问题。

## runtime 字段

| 键 | 默认值 | 范围 | 作用 |
| --- | --- | --- | --- |
| `captureMaxBytes` | 4096 | 0 ~ 1 MiB | 证据层单条响应体最多采集多少字节；`0` = 不采集 |
| `cacheMaxEntries` | 256 | 1 ~ 65536 | 响应缓存条目上限（按 `Vary` 变体计），调小立即淘汰 |
| `cacheMaxBodyBytes` | 524288 | 1 B ~ 16 MiB | 缓存与边缘压缩共用的单条响应体上限 |
| `banAllowLoopback` | true | 布尔 | 封禁闸门是否放行环回地址；关掉后 `127.0.0.1` 也会被封 |
| `loginMaxAttempts` | 5 | 1 ~ 100 | 窗口内允许的失败次数 |
| `loginWindowSecs` | 300 | 5 ~ 86400 | 失败计数窗口 |
| `loginLockSecs` | 60 | 1 ~ 86400 | 首次锁定时长，之后每次再触发翻倍 |
| `loginLockMaxSecs` | 1800 | 1 ~ 86400 | 锁定时长上限，不得小于 `loginLockSecs` |
| `underAttack` | off | off / challenge / ratelimit | Under Attack 模式：关闭 / 挑战页 / 按 IP 限速 |
| `underAttackRps` | 5 | 1 ~ 10000 | 限速模式下每 IP 每秒补充的令牌数（突发 = 3 倍） |
| `botScoreEmpty` | 60 | 0 ~ 100 | 空 UA 的爬虫评分档位 |
| `botScoreScanner` | 95 | 0 ~ 100 | 扫描器 / 攻击工具 UA 的评分档位 |
| `botScoreHeadless` | 80 | 0 ~ 100 | 无头浏览器 / 自动化框架 UA 的评分档位 |
| `botScoreClient` | 70 | 0 ~ 100 | 通用 HTTP 客户端（curl、wget 等）的评分档位 |
| `botScoreCrawler` | 40 | 0 ~ 100 | 搜索引擎 / 社交预览爬虫（Googlebot 等）的评分档位 |
| `botScoreBrowser` | 10 | 0 ~ 100 | 浏览器 UA 的评分档位 |
| `botScoreUnknown` | 30 | 0 ~ 100 | 未识别 UA 的评分档位 |

爬虫评分的档位就是「这个类别的 UA 打几分」：规则条件 `bot_score ≥ 阈值` 与证据层都按当前档位打分，
改档位保存即生效——同一条规则对同一个请求可能因此翻转判定（例如把爬虫档从 40 提到 90 后，
`bot_score ≥ 70` 的规则会开始拦截 Googlebot）。语义见 `docs/geoip.md`。

## Under Attack

除模式与速率外，白名单通过同一接口的顶层键 `attackWhitelist` 提交（字符串数组，整组替换）：

```json
{"runtime": {"underAttack": "challenge"}, "attackWhitelist": ["ip:10.0.0.0/8", "path:/assets"]}
```

- `ip:` 接受单 IP 或 CIDR；`path:` 是路径前缀，必须以 `/` 开头；最多 200 条。
- 白名单优先：命中就直接放行，不挑战也不限速。
- `challenge` 返回 `503` + 校验页，页面脚本写入 `rp_challenge`（10 分钟有效）后刷新；没有 JavaScript 的客户端拿不到。
- `ratelimit` 按 IP 令牌桶拒绝，超限返回 `429` + `Retry-After: 1`。
- 只作用于站点流量（数据面 fallback）；控制台、`/api` 与健康检查不受影响。

请求体示例（可以只传要改的键）：

```json
{"runtime": {"cacheMaxEntries": 512, "banAllowLoopback": false}}
```

## 校验与生效顺序

1. 未知键 → `400`（顶层未知键与 `runtime` 内未知键一样拒绝，避免「保存成功但没生效」）；
2. 类型/范围/跨字段非法 → `422`，错误体带 `field`（如 `runtime.loginLockMaxSecs`），前端直接标红；
3. **全部字段通过后**才落库；运行参数按字段 upsert，界面偏好整块写；
4. 最后才换运行态：`ArcSwap<RuntimeCfg>` 整块替换，同时把缓存容量与登录阈值同步给缓存和限速器。

因此不会出现「一半生效、一半 422」的中间状态。

## 重启后的行为

- `runtime_cfg` 里认得的键逐个覆盖 `rp.toml` 的默认值；坏行/未知键只记一条 `warn` 并跳过，不会让进程起不来。
- 缓存内容不落库（重启即空），但容量上限保留。
- 登录失败计数只在内存里（重启清零），阈值保留。

## 在哪里改

控制台 → 站点 → 设置（`site-settings`，site 0 = 全局），分为常规 / 观测 / 安全 / 账户 / 关于五组。每组一个保存按钮，只提交本组字段。