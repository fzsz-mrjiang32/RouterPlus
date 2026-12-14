# 设计稿索引

本目录收录架构方案与落地状态。评审通过后再分阶段落地，落地状态会在对应文档顶部更新。

| 设计稿 | 状态 | 摘要 |
|---|---|---|
| [cluster.md](cluster.md) | **一期已实现（a14）**：注册/快照/心跳/状态汇总/离线只读/管理 UI；增量与选主待二期 | 主从集群：master 下发配置、slave 离线只读运行、心跳与状态汇总 |
| [cdn.md](cdn.md) | **一期已实现（a14）**：规则/策略化键/统计/清除/UI；条件缓存与 SWR 待二期 | 把站点缓存产品化为按路径规则、命中统计、手动清除的 CDN |
| [websocket-rules.md](websocket-rules.md) | **一期已实现（a14）**：字节透传/头改写/deny/drop/redirect/握手期 mock；帧级 mock 待二期 | 让规则动作覆盖 WebSocket 升级：透传 / Workers mock / 命中改写 / 拦截 |
| [port-protocols.md](port-protocols.md) | **一期已实现（a14）**：HTTP CONNECT/SOCKS5/transparent(降级)+SSRF+UI；SOCKS5 认证/UDP 待二期 | 按端口设置入站协议 http / socks5 / transparent |

每份设计稿都基于当前代码现状（数据模型、接口、代理链路），包含目标边界、数据模型、接入方式、安全风险、分期与验证点。
