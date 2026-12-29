# 部署与升级

面向 **neo 线**的发布包：一个预编译的 `rp` 二进制 + `rp-storm` 压测工具 + 已构建的 `dist/` + `geo/` + `version.json` + **一个**部署脚本。目标机不需要 Rust、Node 或 pnpm。

## 1. 发布包里有什么

```
routerplus-neo-2.0.0-a16-linux-x86_64/
├── rp                 预编译二进制（数据面 + 控制台 + ACME）
├── rp-storm           DDoS 演练 / 压测工具（上线前自测 Under Attack）
├── dist/              预编译前端（index.html + assets/）
├── version.json       版本与 versionCode（脚本据此判断升级/降级）
├── geo/               随包地理数据（DB-IP Lite，CC BY 4.0；含 NOTICE.md 与许可全文）
├── rp.example.toml    配置样例
├── rpctl.sh           一体化部署工具（TUI 菜单；自动判断新装 / 升级 / 回滚）
├── SHA256SUMS         包内所有文件的哈希清单
└── README.md          本仓库 README 的快照
```

没有 `dist/index.html` 的包不允许部署——脚本第一步就会拒绝。

## 2. 最快上手（rpvm，一条命令）

不想碰脚本细节的话，用版本管理器（装完自带 `rpvm` 命令）：

```bash
# 一键安装（下载 + 校验 + rpplus 用户 + systemd 加固，一条命令全包）
curl -fsSL https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/rpvm.sh | sudo sh -s -- install

# 之后升级 / 回滚 / 状态 / 卸载
rpvm update
rpvm rollback
rpvm status
```

## 3. 第一次部署 / 升级（发布包 + rpctl.sh）

```bash
tar -xzf routerplus-neo-2.0.0-a16-linux-x86_64.tar.gz
cd routerplus-neo-2.0.0-a16-linux-x86_64
sudo ./rpctl.sh            # TUI 菜单；已安装则走升级流程
sudo ./rpctl.sh install    # 免菜单直接执行
sudo ./rpctl.sh rollback   # 回滚到上一版本
sudo ./rpctl.sh status     # 状态 + 健康检查
```

默认行为：

| 项 | 默认值 | 参数 |
| --- | --- | --- |
| 安装目录 | `/opt/routerplus` | `--prefix DIR` |
| HTTP 监听 | `0.0.0.0:8080` | `--port N` |
| HTTPS 监听 | `0.0.0.0:8443` | `--tls-port N` / `--no-tls` |
| 控制台前缀 | `/_console` | `--console /path` |
| 管理面独立端口 | **关闭**（默认） | 配置里手工加 `admin_listen`（仅环回） |
| 运行身份 | `rpplus:rpplus` 系统用户（shell=nologin） | 自动创建 |
| 托管方式 | systemd（需要 root） | `--no-systemd`（setcap + su 运行） |

脚本做的事：校验包 → 创建 `rpplus` 用户 → 落盘二进制/前端 → 生成 `rp.toml`（**不写 admin_listen**）→ 写加固的 systemd 单元 → 启动 → 用 `<console>/health` 探活；升级先备份 `.prev`，失败自动回滚，全程记 `history.log`。

### 安全模型（生产默认）

* 专用 `rpplus/rpplus` 系统用户运行，shell 为 nologin——进程被 RCE 也拿不到可登录的 shell；
* systemd `AmbientCapabilities=CAP_NET_BIND_SERVICE CAP_NET_ADMIN`：能绑 80/443 特权端口、能做 nftables 内核封禁，**除此之外没有任何 root 权限**（`CapabilityBoundingSet` 同步收窄）；
* `NoNewPrivileges` / `ProtectSystem=strict` / `PrivateTmp` / `PrivateDevices` / `ReadWritePaths=<data>`——文件系统被改只可能发生在数据目录；
* 管理面独立端口**默认关闭**，管理面只走对外端口的控制台前缀（`/_console/...`），探活走 `/_console/health`；`admin_listen` 只允许绑环回，配了公网地址会拒绝启动。

### ACME（Let's Encrypt）

控制台 → 证书 → 「ACME 签发」，填域名与邮箱即可（HTTP-01，签发是后台任务）。
也可以调 `POST /_console/api/certs/acme`：`{domain, email, directoryUrl?}`，
`directoryUrl` 缺省指向 Let's Encrypt 生产环境（测试请传 staging）。详见 `docs/adr/0007-acme-letsencrypt.md`。
成功签发的证书会在到期前 30 天自动续期；控制台续期表和
`GET /_console/api/certs/acme/renewals` 展示续期状态与失败重试时间。

### 上线前的 DDoS 演练

```bash
./rp-storm --url http://127.0.0.1:8080/ --conns 200 --secs 20   # 压自己的数据面
```

开 Under Attack（challenge / ratelimit）后再压一轮，确认挑战与限速按预期生效。



```bash
# 在**新**版本的发布包目录里
sudo ./update.sh
```

步骤：校验新包 → 比对 `versionCode` → 把当前的 `rp` / `dist` / `version.json` 备份到 `<prefix>/.prev` → 停服务 → 替换 → 启动 → 健康检查。

- 健康检查失败：自动用 `.prev` 回滚，并把失败版本留在 `<prefix>/.failed`，脚本以非 0 退出；
- `versionCode` 变小：拒绝（降级需要显式 `--force`，对应契约 C9.4「破坏性变更只在 minor 边界」）；
- 版本号相同：不做事，除非 `--force`。

## 4. 回滚

```bash
sudo ./update.sh --rollback
```

恢复 `<prefix>/.prev` 里的二进制、`dist/` 和 `version.json`，重启并做健康检查，结果写进 `history.log`。

`.prev` 只保留**上一次**升级前的状态：连续升级两次后，回滚只能回到「第二次升级前」。需要更长的历史请自己做快照（例如 `tar` 整个 `<prefix>`）。

## 5. 目录与文件约定

| 路径 | 内容 | 升级时 |
| --- | --- | --- |
| `<prefix>/bin/rp` | 二进制 | 替换 |
| `<prefix>/dist/` | 前端产物 | 整体替换 |
| `<prefix>/rp.toml` | 配置 | **不动** |
| `<prefix>/data/` | SQLite、管理员口令 | **不动** |
| `<prefix>/version.json` | 当前版本 | 覆盖 |
| `<prefix>/history.log` | `时间 动作 版本` 行 | 追加 |
| `<prefix>/.prev/` | 回滚点 | 每次升级重建 |
| `<prefix>/.failed/` | 升级失败的新版本残留 | 仅失败时写入 |
| `<prefix>/logs/rp.log` | 非 systemd 模式的日志 | 追加 |

## 6. 手工运维命令

```bash
systemctl status routerplus
systemctl restart routerplus
journalctl -u routerplus -n 100 --no-pager
curl -fsS http://127.0.0.1:8081/health
```

`/health` 返回版本与运行时长；`/metrics` 需要登录或 API Key（Prometheus 文本格式）。

管理面（`/api/*`、`/health`、`/metrics`）只在**本地管理端口**（上面这条 `127.0.0.1:8081`）与**控制台前缀**
（`/_console/health`、`/_console/metrics`）上提供；对外端口的根路径一律归数据面，
所以外部探活/监控请走控制台前缀，别再打对外端口的 `/health` 或 `/metrics`。

## 7. 已知限制

- **没有优雅退出**：收到 SIGTERM 时在途请求会被硬断，写队列里的尾部观测可能丢。systemd 单元里 `TimeoutStopSec=15` 只是等进程退出，不做排空。见 [`waivers/0003`](waivers/0003-graceful-shutdown.md)，到期 2027-03-31。
- **没有 down 迁移**：升级只能向前；回滚靠 `.prev` 里的整包（含旧二进制），如果新版本已经改过数据库结构，回滚前请先备份 `data/`。见 [`waivers/0001`](waivers/0001-down-migrations.md)。
- 目前只发布 `linux-x86_64`；其它平台需要自行 `cargo build --release` 并用同样的目录结构打包。