# 设计稿索引

本目录收录架构方案与落地状态。评审通过后再分阶段落地，落地状态会在对应文档顶部更新。

| 设计稿 | 状态 | 摘要 |
|---|---|---|
| [cluster.md](cluster.md) | **一期已实现（a14）**：注册/快照/心跳/状态汇总/离线只读/管理 UI；增量与选主待二期 | 主从集群：master 下发配置、slave 离线只读运行、心跳与状态汇总 |
| [cdn.md](cdn.md) | **一期已实现（a14）**：规则/策略化键/统计/清除/UI；条件缓存与 SWR 待二期 | 把站点缓存产品化为按路径规则、命中统计、手动清除的 CDN |
| [websocket-rules.md](websocket-rules.md) | **一期已实现（a14）**：字节透传/头改写/deny/drop/redirect/握手期 mock；帧级 mock 待二期 | 让规则动作覆盖 WebSocket 升级：透传 / Workers mock / 命中改写 / 拦截 |
| [port-protocols.md](port-protocols.md) | **一期 + SOCKS5 认证二期已实现（a14）**：HTTP CONNECT/SOCKS5(CONNECT+用户密码认证)/transparent(降级)+SSRF+UI；UDP ASSOCIATE 待二期 | 按端口设置入站协议 http / socks5 / transparent |
| [nest-dataplane-decoupling.md](nest-dataplane-decoupling.md) | **部分实现 + 迁移设计**：Rust engine 已独立进程；nest 档数据面仍在主进程，完全拆出列二/三期 | NestJS 控制面 / 数据面解耦的真实边界与分期路径 |

每份设计稿都基于当前代码现状（数据模型、接口、代理链路），包含目标边界、数据模型、接入方式、安全风险、分期与验证点。

> **a14 UI/交互/文档改动**：导航从 7 项收敛为 6 项（站点与路由合并为单一入口）；规则/规则组/WAF 统一为「规则」菜单（弹窗管理）；Workers 与 Pages 合并并支持独立进程隔离（`WORKER_ISOLATION=process`）；匹配试算（dry-run）移除；API 密钥页新增交互式 API 文档（防漂移测试锁定端点）；建立设计令牌守卫（`pnpm lint:tokens`）；流量路径展示标准化（去方括号/空格）；待识别设备号新增自动补反查。详见 `docs/releases/a14.md`。
