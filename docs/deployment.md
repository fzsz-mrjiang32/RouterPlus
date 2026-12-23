# 部署与升级

面向 **neo 线**的发布包：一个预编译的 `rp` 二进制 + 已构建的 `dist/` + `version.json` + 两个脚本。目标机不需要 Rust、Node 或 pnpm。

## 1. 发布包里有什么

```
routerplus-neo-2.0.0-a1-linux-x86_64/
├── rp                 预编译二进制（数据面 + 管理面 + 静态资源）
├── dist/              预编译前端（index.html + assets/）
├── version.json       版本与 versionCode（脚本据此判断升级/降级）
├── geo/               随包地理数据（DB-IP Lite，CC BY 4.0；含 NOTICE.md 与许可全文）
├── rp.example.toml    配置样例
├── deploy.sh          首次部署
├── update.sh          升级 / 回滚
├── SHA256SUMS         包内所有文件的哈希清单
└── README.md          本仓库 README 的快照
```

没有 `dist/index.html` 的包不允许部署——脚本第一步就会拒绝，避免「装上去打开是空白页」。

## 2. 第一次部署

```bash
tar -xzf routerplus-neo-2.0.0-a1-linux-x86_64.tar.gz
cd routerplus-neo-2.0.0-a1-linux-x86_64
sudo ./deploy.sh
```

默认行为：

| 项 | 默认值 | 参数 |
| --- | --- | --- |
| 安装目录 | `/opt/routerplus` | `--prefix DIR` |
| HTTP 监听 | `0.0.0.0:8080` | `--port N` |
| HTTPS 监听 | `0.0.0.0:8443` | `--tls-port N` / `--no-tls` |
| 管理面（仅本机） | `127.0.0.1:8081` | `--admin-port N` |
| 托管方式 | systemd（需要 root） | `--no-systemd` |

脚本做的事，按顺序：

1. 校验包完整性（`sha256sum -c SHA256SUMS`）；
2. 校验版本一致：`rp --version` 必须等于 `version.json` 去掉 `neo-` 前缀的值，否则直接失败（防止二进制和版本号对不上）；
3. 拷 `rp` 到 `<prefix>/bin/rp`，用新 `dist/` 原子替换 `<prefix>/dist`（先写 `dist.new` 再 mv）；
4. 没有 `<prefix>/rp.toml` 就按参数生成一份（`web_dir` 指向 `<prefix>/dist`，`data_dir` 指向 `<prefix>/data`）；
   包里有 `geo/` 时一并装到 `<prefix>/bin/geo/`，并在生成的配置里写好 `geoip_db` / `geoip_asn_db`；
5. 写 `/etc/systemd/system/routerplus.service`（或 `--no-systemd` 时用 pid 文件 + `logs/rp.log`）；
6. 轮询 `http://127.0.0.1:8081/health` 直到就绪（最多 20 秒），失败则打印日志并退出非 0；
7. 记录版本：写 `<prefix>/version.json`，追加 `<prefix>/history.log`。

首次登录：`<prefix>/data/admin-password`（0600）里是随机口令，或部署前在 `rp.toml` 里设置 `admin_password`。控制台在 `http://<host>:8080/_console`。

## 3. 升级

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