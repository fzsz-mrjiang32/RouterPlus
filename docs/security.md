# 安全模型（会话 / 代理信任 / 证书私钥）

## 浏览器会话

- 登录成功由后端下发 `rp_session` cookie：`HttpOnly` + `SameSite=Lax`；HTTPS 下再加 `Secure`。
- 前端**不再**把令牌写 localStorage。正常部署只靠 cookie；某些预览/反代会丢弃 `Set-Cookie`，此时登录令牌只放**内存**并在请求里带 `Authorization`，刷新即失效。
- 401 时前端跳登录页；登出清 cookie。会话令牌在库里只存 sha256。

## 代理信任（X-Forwarded-*）

- `client_ip`：只有来自 `trusted_proxies` 的对端，`X-Forwarded-For` 才会被采信。
- `X-Forwarded-Proto: https` 同理：直连客户端伪造它不会让 cookie 变成 `Secure`，也不会影响挑战 cookie。
- TLS 监听器注入的 `RequestScheme` / `TlsInfo` 优先级最高，不依赖任何请求头。

## 证书私钥（静态加密）

- 私钥以 `enc:v1:<base64>` 存在 SQLite 的 `certs.key_pem`，算法 AES-256-GCM。
- 密钥在 `data/keyring.key`（首次启动生成 32 字节，权限 0600）；不会写日志、不会通过 API 返回。
- 历史明文私钥在启动时自动就地加密（`encrypt_legacy_cert_keys`）。
- **备份必须同时保护 `keyring.key`**：只拷 `routerplus.db` 的备份恢复后私钥不可用；反过来单独泄露 db 也拿不到私钥。
- 换机器迁移：`data/` 整个目录一起搬；丢 keyring 只能重新签发/上传证书。

## 已知边界

- keyring 与数据库在同一台机器上：能同时读 `data/` 的攻击者仍可解密。这挡的是「拖库 / 备份泄露」，不是主机被完全控制。
- TLS 私钥只在进程内解密，交给 rustls 的 SNI 解析器；不跨进程传输。

## 对外端口上管理面的暴露范围

对外监听端口（数据面 + 控制台）上**不挂任何管理面路由**：除控制台前缀外，
一切路径（包括 `/api/*`、`/health`、`/metrics`）都归**数据面**——有站点/Page 接手就回源或走规则，
谁都不接手就是数据面的 404，不会出现管理面的 401。

管理面只出现在两个地方：

| 入口 | 路径 | 可达范围 |
| --- | --- | --- |
| 控制台前缀 | `/_console/api/*`、`/_console/health`、`/_console/metrics`（前缀可在设置里改） | 对外端口，需登录（`health` / `session` 除外） |
| 本地管理端口 `admin_listen` | 根路径 `/api/*`、`/health`、`/metrics` | 仅本机（默认 `127.0.0.1`） |

这样站点自己的 `/api/*`、`/health`、`/metrics` 永远不会被管理面抢走（issue #22），
外部也拿不到 `/api/system/info` 这类运行信息。

⚠️ 运维注意：探活与监控请指向**管理端口**（`http://127.0.0.1:<admin_port>/health`）或控制台前缀
（`/_console/health`、`/_console/metrics`）；对外端口根路径的 `/health`、`/metrics` 已不再由 RouterPlus 应答。根路径 `/` 同样一律数据面：无站点命中即 404，不重定向到控制台（避免向前缀扫描泄露控制台位置）。
