# 部署指南

两个部署通道：

| 通道 | 适用场景 | 命令 |
| --- | --- | --- |
| 预构建一键部署 | 低配设备、不想装 Node 工具链 | `curl … deploy.sh \| OTA_VERSION=v0.11.2-rc.1 bash` |
| 源码部署 | 要改代码、开箱即用 | `pnpm install && pnpm build && pnpm start` |

两种通道最终都是**单进程 Node 服务 + SQLite 单文件**，不需要 Docker / Redis / MySQL。

## 1. 环境

- Linux（systemd 可选），Node.js **≥ 20**（含 `node` 与 `npm`/`pnpm`），`curl`
- 若从源码构建：`corepack enable && pnpm install --frozen-lockfile`
- 代理端口默认 8080（明文 HTTP），控制台默认挂在 `/_console`

## 2. 预构建部署（推荐）

```bash
# 指定本次预发布版本，避免误装更新版本
curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh \
  | OTA_VERSION=v0.11.2-rc.1 bash

# 国内直连 GitHub 慢时，脚本本身走镜像
curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/scripts/deploy.sh \
  | OTA_VERSION=v0.11.2-rc.1 OTA_DOWNLOAD_HOST=https://gh-proxy.com bash
```

脚本会：选版本 → 从权威源拉 `manifest.json` → 拉 `update-script` 校验 sha256 → 交给 `update.sh` 下载 `project.b64` 并按 manifest 里的 sha256 二次校验 → 备份原目录 → 解包 → 复用已有 `.env` / `prisma/data` → 迁移 → 重启 systemd。任何一步失败会瞬时空洞回滚。

可用环境变量：

| 变量 | 说明 |
| --- | --- |
| `OTA_VERSION` | 版本 tag，如 `v0.11.2-rc.1`；不填则列出 Releases 让你选 |
| `OTA_BASE` | 完整下载地址，最高优先级，如 `https://github.com/fzsz-mrjiang32/RouterPlus/releases/download/v0.11.2-rc.1` |
| `ROUTERPLUS_DIR` | 安装目录，默认 `/opt/routerplus` |
| `OTA_DOWNLOAD_HOST` | 强制下载镜像前缀，如 `https://gh-proxy.com` |
| `OTA_MIRROR` | 自动镜像列表，逗号分隔；`off` 关闭 |
| `OTA_INTERACTIVE` | `0` 关闭所有交互（管道/定时任务里默认就是 0） |

## 3. 源码部署

```bash
git clone https://github.com/fzsz-mrjiang32/RouterPlus.git
cd RouterPlus
cp .env.example .env
# 编辑 .env：ADMIN_PASSWORD、JWT_SECRET、UPSTREAM_BASE、HTTP_PORT 等
pnpm install --frozen-lockfile
pnpm build
pnpm start                    # = prisma migrate deploy + node dist/main.js
```

首次启动会建库、写管理员 bcrypt 哈希、生成自签证书。打开 `http://<host>:8080/_console`，用 `.env` 里的 `ADMIN_PASSWORD` 登录。

systemd 单元：

```ini
[Unit]
Description=routerplus
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/RouterPlus
EnvironmentFile=/opt/RouterPlus/.env
ExecStart=/bin/bash /opt/RouterPlus/scripts/start.sh
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

> `.env` 里的 `ADMIN_PASSWORD` **只在首次建库时生效**；之后改口令要在控制台里操作或重建 `AdminUser`。`JWT_SECRET` 建议 32 字节随机串。

### 从旧品牌（cloudctl-lab）就地升级

v1.0.1 起，`deploy.sh` 的安装目录探测包含旧品牌路径，**不会**把老机器当成全新安装：

```
/opt/routerplus  /opt/rpplus
/opt/cloudctl-lab  /opt/node-proxy-mitm  /root/cloudctl-lab  /root/node-proxy-mitm
/root/RouterPlus  /root/rpplus  $HOME/RouterPlus  /srv/rpplus
```

按上面顺序取第一个「有 `package.json` 或 `.env`」的目录，命中旧路径时日志会提示：

```
[deploy] 检测到旧品牌安装目录（/opt/cloudctl-lab）：沿用原目录就地升级，.env / 数据库 / rule-assets 全部保留
```

行为说明：

- **就地升级，不搬家**：新代码直接装回原目录，`.env` / `prisma/data/*.db` / `packages/server/data`（含 `rule-assets`）由 `update.sh` 的保留清单整体迁回，零丢失。
- **旧 systemd 单元照样能重启**：`cloudctl*.service` / `node-proxy*.service` 与 `rpplus*.service` 一同纳入匹配，路径未变所以重启即生效。想改成新名字可手工 `systemctl disable --now cloudctl-lab && systemctl enable --now rpplus`。
- **旧数据文件名**（如 `prisma/data/cloudctl.db`）会被自动识别并加入保留清单。
- 想强制换到新目录：`ROUTERPLUS_DIR=/opt/routerplus`，但需自己把 `.env` 与数据目录搬过去。

## 4. 关键配置

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| `HTTP_PORT` / `PORT` | 8080 | 明文 HTTP 端口；平台注入的 `PORT` 优先 |
| `TLS_ENABLED` / `HTTPS_PORT` | 1 / 443 | 双栈；首次启动自签证书落在 `prisma/data/tls/` |
| `CONSOLE_PATH` / `CONSOLE_ENABLED` | `/_console` / 1 | 控制台前缀；改后需重启 |
| `UPSTREAM_BASE` | `https://s.boeyu.com` | 真实上游；仅首次建库写入，之后以控制台设置页为准 |
| `DATABASE_URL` | `file:./data/rpplus.db` | 相对 `packages/server/prisma` |
| `HMAC_ENFORCE` | 1 | 控制台 API 验签，排障时才置 0 |
| `MASK_SENSITIVE_BODY` | 0 | 请求体落库前打码 |
| `MASK_SENSITIVE_HEADERS` | 0 | 请求头（`authorization`/`cookie`）打码；默认关才能原文落库并按令牌追踪用户 |
| `OTA_BASE_URL` / `OTA_SHARE_CODE` | 空 | 在线更新源；也可在「设置 → 网络与 HTTPS」改，存库即时生效 |

更多变量见 [README](../README.md#环境变量) 与 `.env.example`。

**不要长期把明文 HTTP 端口暴露公网**：客户端要求 http 才能跳过证书校验，所以 8080 应仅对内网/VPN 开放；确需公网时至少保留控制台密码并限制来源 IP，管理端口建议放 TLS 之后。

## 5. OTA 更新

预发布的更新源地址：

```
https://github.com/fzsz-mrjiang32/RouterPlus/releases/download/v0.11.2-rc.1
```

- **新装/重装**：直接按第 2 节跑 `deploy.sh`。
- **应用内 OTA**：控制台「设置 → 网络与 HTTPS → 更新源地址」填下面的完整 URL，再到「关于 → 检查更新 / 立即更新」。服务端先校验更新源是权威域名（GitHub / gh-proxy）→ 拉 `manifest.json` → 核对 `update.sh` sha256 → `update.sh` 再核对 `project.b64` sha256。v0.11.8.1 起 manifest 不再签名，信任来自「权威源 + 哈希一致」。

### 应用内 OTA 更新地址怎么填

更新源是**一个完整 URL**，填在「设置 → 网络与 HTTPS → 完整更新 URL」这一个输入框里，后端会自动拆成 base + 分享码存库（历史的两字段配置会自动合并显示）：

| 场景 | 填写示例 | 说明 |
| --- | --- | --- |
| 公开 Release（无分享码） | `https://github.com/fzsz-mrjiang32/RouterPlus/releases/download/v0.11.2-rc.1` | 直接粘贴 Release 目录 URL，**不要带文件名** |
| 带分享码的网盘/私有源 | `https://pan.example.com/ota/abc123?sharecode=s3cr3t` | 只有 `sharecode` 一个 query 参数会被接受 |
| 自建离线源 | `https://ota.internal.example.com/rpplus` | 目录里需有 `manifest.json` + `update.sh` + `update-script` + `project.b64` |

填写规则（否则保存会报 400）：

- **必须是 `https://`**：明文 `http://` 默认拒绝（中间人可替换升级脚本）。确需应急时在服务环境变量加 `OTA_ALLOW_HTTP=1` 并重启。
- **只保留 scheme + 主机 + 路径**：不能带 `#` 片段；query 只允许 `sharecode=` 一个参数，其它参数一律拒绝（如 `?foo=bar` 会报错）。
- **字符白名单**：只允许字母、数字、`.` `-` `_` `~` `:` `/`，`%` 空格 引号 `$` 反引号等一律拒绝（防止拼进升级脚本时命令注入）；长度上限 500 字符。
- **不要指向单个文件**：地址是"目录前缀"，运行端会在后面拼 `/manifest.json`、`/update-script`。填成 `…/manifest.json` 会导致请求 `…/manifest.json/manifest.json` 而 404。

保存后到「关于」页点检查更新；未配置时该页会提示"未配置更新源"。更新默认后台执行约 1–3 分钟，失败自动回滚，日志见 `/var/log/rpplus-ota.log`。
- **fork / 自建发布**：权威源判定 = 域名在白名单内 **且** 路径带官方仓库 slug（`fzsz-mrjiang32/RouterPlus`）。用 fork 发版时把 `OTA_TRUSTED_REPOS` 改成自己的 slug 即可，不必关掉整层校验。
- **自建离线源（v0.11.8.1 起需要显式放行）**：更新源白名单默认只认 GitHub / gh-proxy 等权威域名，指向内网镜像会被拒绝并报 `ota_source_untrusted`。确需自建源时在服务环境变量里加 `OTA_ALLOW_ANY_SOURCE=1` 并重启；此时只剩 sha256 一致性校验，**源本身的安全性由你自己保证**。
- **从 ≤ v0.11.0 的实例做应用内 OTA**：老实例仍走 ed25519 验签，升级到 v0.11.8.1 时用 `deploy.sh` 最省事（脚本不再依赖公钥环）。

离线自建更新源时，把 Release 的三个文件放到同一目录，其中脚本要**另存一份叫 `update-script`**（运行端拉这个路径，`.sh` 后缀容易被 WAF 拦）：

```
<更新源>/
  manifest.json
  update.sh
  update-script     # 与 update.sh 内容完全相同
  project.b64
```

日志：`/var/log/rpplus-ota.log`（不可写时退回安装目录 `.ota.log`）。

## 6. 备份与恢复

需要备份的只有三项：

```bash
cp packages/server/prisma/data/rpplus.db  backup/rpplus.db   # 所有配置/会话/流量/策略/密钥哈希
cp -a packages/server/prisma/data/tls       backup/tls           # 自签/ACME 证书
cp .env                                     backup/.env          # 端口、首次初始化用口令
```

恢复时停服务 → 覆盖回去 → `pnpm start`（迁移幂等）。OTA 更新自身也会保留 `.env` 与数据目录，失败自动回滚。

## 7. API 密钥（供 ygk-query 等外部系统调用）

控制台「设置 → 安全 → API 密钥」创建 `npk_` 前缀密钥，勾选所需 scope（`policy:read` / `policy:write` / `sessions:read` / `sessions:write` / `traffic:read`），明文只在创建时显示一次，库里只存哈希。调用时：

```bash
curl -H 'Authorization: Bearer npk_…' \
  'http://127.0.0.1:8080/_console/api/v1/me'
```

完整的 scope、端点与错误码见 [api-keys.md](api-keys.md)。
