# neo-2.0.0-a11（pre-release）

- 日期：2026-12-18
- 版本：`neo-2.0.0-a11`，`versionCode = 211`
- 渠道：pre-release

## 1. 能力变化

**流量页重做（按请求 / 按 IP）**

- 顶部切换「按请求 / 按 IP」：请求视角改成自绘列表（状态色、方法徽标、等宽路径、缓存/拦截小徽标），不再用默认表格皮肤；手机是两行卡片。
- 新增 `traffic.ips`：`GET /api/traffic/ips` 按客户端 IP 聚合请求数、拦截数、进出字节、Host 数、首次/最近时间；站点作用域自动过滤。
- IP 视角每行可直接「封禁」或「只看该 IP 的请求」。

**头像**

- `profile.avatar`：头像以 data URL 存在 `users.avatar`（迁移 0010），随 `/api/auth/me` 与登录响应返回；支持 PNG/JPEG/WebP/GIF，解码后 ≤ 256 KiB。
- 个人资料页可选择/移除头像；顶栏和侧栏显示真实头像，没有头像时仍用用户名首字母。

**封禁弹窗**

- 流量详情、按 IP 列表、封禁页的新建封禁统一改成弹窗；字段为 IP/CIDR、403 或 drop、TTL、原因。

**筛选**

- 保持 a10 的字段网格 + 条件胶囊交互；请求视角与 IP 视角共用一个时间范围。

## 2. 迁移步骤

执行 `0010_users_avatar`：`users` 增加 `avatar TEXT NOT NULL DEFAULT ''`。旧账号没有头像，显示首字母。

## 3. 回滚命令

```bash
sudo ./update.sh --rollback
```

回到 a10；`users.avatar` 列保留，旧版本忽略。头像数据不参与回滚，重新上传即可。

## 4. 已知问题

- 本版**没有**实现 GeoIP、爬虫评分、WAF 并入规则：这三项涉及规则模型与外部数据源，按契约需要 ADR + 迁移，已在 `docs/adr/0004-rule-conditions-geo.md` 给出设计与分步计划，待确认后实施。
- 按 IP 聚合目前只统计摘要表（采样后），未命中采样的请求不计入。
- IP 视角的 Host 数是 `COUNT(DISTINCT host)`，不含路径分布。
