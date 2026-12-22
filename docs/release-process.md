# 版本与发布流程

## 1. 版本号

| 位置 | 值 | 说明 |
| --- | --- | --- |
| `version.json` | `neo-2.0.0-a1` | 产品版本（对外、健康检查、部署脚本读这个） |
| `version.json` 的 `versionCode` | `201` | 单调递增整数，只用于「能不能升级」 |
| `backend/Cargo.toml` | `2.0.0-a1` | 语义化版本，Cargo 不允许 `neo-` 前缀 |
| `frontend/package.json` | `2.0.0-a1` | 与后端同步 |
| `capabilities.yaml` 的 `since` | `neo-2.0.0-a1` | 能力首次出现的产品版本 |

规则：

- 产品版本 = `neo-` + 语义化版本；两处必须能对上，`deploy.sh` / `update.sh` 会用 `rp --version` 校验（对不上直接拒绝部署）。
- `versionCode` 每次发布**至少 +1**，不参与语义；`2.0.0-a1 = 201`（上一代 `2.0.0-b3 = 117`，所以 neo 能覆盖升级）。
- 预发布用 `-aN`（alpha）、`-bN`（beta）、`-rcN`；正式版去掉后缀。
- `channel` 字段：`pre-release` / `stable`，发布脚本与 release note 都按它写。

## 2. 发一个预发布（以 neo-2.0.0-a1 为例）

```bash
# 迁移约定：NNNN_name.sql 必须配 NNNN_name.down.sql（xtask model check 会拦）
# 回滚演练：按版本倒序执行 down 文件，再重新 up 一次

# 0) 前置：门禁全绿
cargo xtask check
(cd backend && cargo test)
(cd frontend && pnpm build)

# 1) 改版本（三处 + 一处登记）
#    version.json: version = neo-2.0.0-a1, versionCode = 201, channel = pre-release
#    backend/Cargo.toml: version = "2.0.0-a1"
#    frontend/package.json: "version": "2.0.0-a1"
#    capabilities.yaml: 新能力的 since 写 neo-2.0.0-a1

# 2) 构建
(cd frontend && pnpm build)                 # → frontend/dist
(cd backend && cargo build --release)       # → backend/target/release/rp

# 3) 打包（release/ 目录，不进 git）
NAME=routerplus-neo-2.0.0-a1-linux-x86_64
mkdir -p release/$NAME/dist
cp backend/target/release/rp release/$NAME/
cp -a frontend/dist/. release/$NAME/dist/
cp -a backend/geo release/$NAME/geo          # 随包 DB-IP Lite（CC BY 4.0，含 NOTICE 与许可全文）
cp version.json backend/rp.example.toml deploy.sh update.sh README.md release/$NAME/
(cd release/$NAME && find . -type f ! -name SHA256SUMS | sort | xargs sha256sum > SHA256SUMS)
tar -C release -czf release/$NAME.tar.gz $NAME

# 4) 发布说明：四段齐全（C9.8）
#    docs/releases/neo-2.0.0-a1.md：能力变化 / 迁移步骤 / 回滚命令 / 已知问题

# 5) 打 tag
git tag -a neo-2.0.0-a1 -m "neo-2.0.0-a1 (pre-release)"
```

`deploy.sh` / `update.sh` / `version.json` 必须一起进包：少了脚本没法部署，少了 `version.json` 脚本会拒绝执行。

## 3. release note 四段（缺段即不发版，C9.8）

1. **能力变化**：新增 / 降级 / 下线，逐条对应 `capabilities.yaml` 的 id 与状态；
2. **迁移步骤**：数据迁移、配置变化、需要人工做的事（没有就写「无」）；
3. **回滚命令**：一条能直接粘贴的命令，以及数据是否需要恢复；
4. **已知问题**：本次带出去的债（引用 `docs/waivers/NNNN`），不要写成「暂无」。

## 4. 发布前检查清单

- [ ] `cargo xtask check` 全绿（能力 / 模型 / 行数 / 豁免 / 存量债 / OpenAPI）
- [ ] `cargo test`（27 单测 + 28 e2e）通过
- [ ] `pnpm build` 通过，`frontend/openapi.json` 与后端一致
- [ ] 发布包含 `geo/`（两个 MMDB + `NOTICE.md` + `LICENSE-CC-BY-4.0.txt`），且 SHA256SUMS 覆盖它们
- [ ] `version.json` / `Cargo.toml` / `package.json` 三处版本一致
- [ ] 在预发环境跑一次 `deploy.sh` → `update.sh` → `update.sh --rollback`（C9.5 回滚演练），把耗时写进 release note
- [ ] release note 四段齐全

## 5. 与旧版本的关系

neo 线是重写版的产品线：数据面、控制面、配置格式都与 `2.0.0-b3`（五进程）不同，**不支持原地升级**。要从 b3 迁到 neo：

1. 在 neo 上重建站点 / 规则 / WAF / 封禁（旧库的表结构不兼容，见 `docs/waivers/0001`）；
2. 证书可以导出 PEM 后重新上传；
3. 旧版本继续保留在 `v2.0.0-b3` 标签里，可随时回退部署。