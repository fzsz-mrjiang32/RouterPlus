# neo-2.0.0-a17 发布说明

- 版本：`neo-2.0.0-a17`（versionCode 217，pre-release）
- 日期：2026-12-31
- 主题：安全加固 + 建站体验重构 + 测试纪律（升级评审依据：`docs/upgrade/01-prd.md`、`02-architecture.md`、`03-qa-report.md`）

## 1. 能力变化

### 安全（架构师审计 S-01~S-20，本轮修复清单）

| 编号 | 变化 | 说明 |
| --- | --- | --- |
| S-01（高） | `attack.gate` 行为修正 | 挑战 nonce 从「校验即消费」改为「窗口内可复用 + 绑定签发 IP」，TTL 600s→120s，nonce 表加 50 万容量上限与摊销清理。修复前挑战模式下页面第 2 个子资源就被打回 503，防护模式实务上不可用；修复后挑战模式吞吐 2170 → 19627 RPS（p99 97ms → 19ms） |
| S-02（中） | `traffic.sampling` 修复 | 批内伪随机乘法改 `wrapping_mul`。修复前默认采样率（0.05）下批次第 14 条起溢出，debug 构建 panic 杀死写库任务，之后流量明细与聚合永久不落库 |
| S-03（中） | `proxy.forward` 头净化补齐 | `X-Real-IP` 按真实客户端 IP 重写、`Forwarded` 移除，上游不再看到可伪造的来源 IP；WebSocket 隧道同口径 |
| S-04（中） | `X-Forwarded-Proto` 语义修正 | 取客户端入口 scheme（TLS 标记 / 可信反代），不再误用上游 scheme |
| S-05（中） | ACME 收紧 | `directoryUrl` 主机必须解析到公网 IP（`acme_allow_private_directory` 显式放行内网目录）；签发需要 admin；错误文本不再透传底层细节；`account.json` 0600；挑战 token 守卫式清理 |
| S-06（中） | 信息暴露面收紧 | `/api/system/info` 与 `/api/openapi.json` 移入登录后可见；未登录一律 401 |
| S-07（中） | 控制台安全响应头 | CSP / X-Content-Type-Options / X-Frame-Options / Referrer-Policy / HSTS（HTTPS 下），SPA 壳 `no-cache` |
| S-08 / S-09 / S-20 | 超时与连接 | 入站请求头/体与上游连接/响应超时；出向连接 TCP_NODELAY；隧道连接超时与 TLS 配置复用 |
| S-10~S-19（低） | 逐项修复 | viewer 豁免改精确路径白名单；redirect target 控制字符校验；`trafficSampleRate` 持久化；缓存键含端口；挑战 token 清理等（明细见 `02-architecture.md` §1.2） |

### 契约与接口

- **Host 冲突 409**：`POST/PUT /api/sites` 校验 serverNames 与其他站点 / Page 冲突，错误体带 `conflict: {kind, id, name}`。修复前同一 Host 后建站点会静默接管流量。
- **空上游允许 + 502 短路**：`validate_site` 允许 `upstream_host` 为空（整站跳转型站点），数据面对空上游返回 502 `upstream_not_configured`。
- **新增 `GET /api/sites/{id}/readiness`**：站点就绪度（host 冲突 / 上游 / 证书 / TLS 监听 / 页面就绪 / 启用）+ 最近 24h 访问采样，供建站向导、站点概览、首屏待办共用。
- `capabilities.yaml` 新增 `console.site_readiness`、`console.site_settings`；`version.json` bump 至 `neo-2.0.0-a17`。

### 控制台（前端重构）

- 信息架构重排：全局导航三组 9 项（站点 / 页面 / 概览 / 流量 / 封禁 / 文件 / 设置 / 账号 / API Key），站点作用域 6 项（新增「页面」「站点设置」）；全局设置从伪站点 `/sites/0/settings` 上移为一级 `/settings`（旧地址 302 兼容）。
- **建站向导**：5 步（类型 + 域名 → 内容来源 → HTTPS → 检查清单 → 完成），串行创建 + 幂等重试，完成页给 `curl -I` 验证命令与四个出口；`tls_listen` 未配置时 HTTPS 步骤阻断并说明。
- 首屏概览重构：待办条 / 站点状态区 / 流量区 / 折叠的机器负载；0 站点时空状态引导。
- 站点列表卡片化 + 状态列（HTTPS / 启用 / 来源 / 规则数 / 24h 请求）+ Host 冲突告警。
- viewer 只读约束（写按钮禁用）；危险操作统一 `ConfirmDanger`（loading 防连点、删除站点需输入名称）；统一空状态组件；移动端「更多」抽屉（375px 下全部入口可达）。
- 文案去 AI 味：禁词门禁 + 术语表 + 16+5 条逐条改写（`docs/upgrade/01-prd.md` §7）。

### 测试与工程纪律

- 测试规模：Rust 57→81 单测、75→86 e2e；前端 30→52 条（16 个 spec）。
- 两条不稳定 e2e 去脆化（绝对墙钟阈值改相对基线比较；并发建连退避重试），细节见 `docs/upgrade/03-qa-report.md` §2。
- 新增编译期 `const` 断言与第七道门禁 `discipline check`（UI 禁词 / 裸枚举 / 硬编码色值 / 静态假状态 / 测试侥幸信号 / 前后端常量一致性）。
- 新增 `docs/REPO-DISCIPLINE.md`（仓库纪律指南）。

## 2. 迁移步骤

- 数据库：无新迁移（0001–0019 不变），数据无需恢复。
- 配置：无新增必填项。可选：内网用户使用非公网 ACME 目录时在 `rp.toml` 加 `acme_allow_private_directory = true`。
- 需要人工做的：外部监控若匿名抓取 `/api/system/info` 或 `/api/openapi.json`，需改走登录态或管理端口（未登录现在返回 401）。
- 前端书签：`/sites/0/settings` 会 302 到 `/settings`，无需处理。

## 3. 回滚命令

```bash
sudo ./rpctl.sh rollback     # 回到上一次升级前的 rp / dist / version.json
```

- 无数据库格式变化，回滚不涉及数据恢复。
- 行为回滚点：`git revert` 对应提交即可；挑战闸门语义变更集中在 `backend/src/attack.rs`，头净化集中在 `backend/src/proxy.rs` 的 `forward()` 与 `upgrade.rs`。

## 4. 已知问题

- 压测高峰期（>1.5 万 RPS 持续写入）管理面偶发 SQLite `database is locked`（一次设置写入 500）；常规操作不受影响，观察项。
- 限速模式下约 1.4% 请求在配置热更新瞬态返回 404（压测中途修改站点配置触发快照切换所致，实际运维不叠加该场景）。
- 性能数字为 debug 构建、共享沙箱环境，绝对值仅供相对对比；发布前建议 `cargo build --release` 复测。
- ACME 仍无到期自动续期（a16 已知项，本轮未变）；`cert.acme` 状态为 implemented（HTTP-01）。
- 前端无浏览器级截图走查，人工走查清单见 `docs/REPO-DISCIPLINE.md`。
