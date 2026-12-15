# 发布流程规范（Release Process）

本文件是发版的**唯一权威说明**。每次发版严格照做，文案格式与交付步骤不再靠对话里手敲。
脚本把可固化的部分全部固化：`ota-release.mjs` 生成发布契约，`github-release.mjs` 消费契约发布。

## 1. 版本体系

- `version.json` 的 `version`（展示，如 `2.0.0-a10`）+ `versionCode`（整型，如 `109`）双字段。
- **OTA 只按 `versionCode` 判断新旧**；展示版本含预发布后缀不参与比较。
- 每次发版 `versionCode` 必须 +1，`version` 后缀递增（`a9` → `a10`）。

## 2. 发布格式（固定）

**tag / 标题只写版本号，正文只写更改内容**，不再套固定模板、不写元数据块：

| 项 | 格式 | 示例 |
| --- | --- | --- |
| tag | `<version>`（不带 `v` 前缀） | `2.0.0-b1-1` |
| 标题 | `<version> (<versionCode>)` | `2.0.0-b1-1 (115)` |
| 正文 | `docs/releases/<version>.md` 原文，只写本次更改 | 见 `docs/releases/b1-1.md` |
| 平台分发包 | `dist-<versionCode>_linux_<arch>.zip` | `dist-115_linux_x86-64.zip`、`dist-115_linux_arm64.zip` |

- 分发包内即部署根目录结构（仓库跟踪文件 + `packages/server/dist` + `packages/web/dist`
  + 对应架构的 `packages/engine/target/release/rpplus-engine`），x86-64 与 arm64 各一份。
- 应用内 OTA 仍依赖 `manifest.json` / `update.sh` / `project.b64` 三件套，这三件继续作为资产上传。
- 「本次更新」片段（`docs/releases/<version>.md`）写法约定：
  1. 按**主题**分 `###` 小节（引擎 / 前端 / 修复 / 性能…），不要流水账。
  2. 每小节先一句话点明「相对上一版改了什么」，再用 `-` 列关键改动。
  3. 涉及**仍未迁移/回退**的能力，单独一段加粗标注，避免用户误判为已支持。
  4. 术语用反引号（`rewriteSteps`、`versionCode`），档位/字段名与代码一致。
- 预发布后缀（`-aN` / `-bN` / `-rcN`）自动标 `prerelease`。

## 3. 交付步骤（标准 8 步）

> 下面命令均在项目根目录执行。`<N>` = 版本后缀，`<CODE>` = 整型版本号。

### 步骤 1：提升版本号
同步修改以下文件的版本字面量（不可用全局替换，需区分「当前版本」与「历史叙述」）：

| 文件 | 改动 |
| --- | --- |
| `version.json` | `version`、`versionCode` |
| `package.json`、`packages/{cli,server,web}/package.json` | `version` |
| `packages/engine/Cargo.toml` + `Cargo.lock` | `version`（lock 只改 `rpplus-engine` 块） |
| `packages/server/src/version/build-version.ts` | `BUILD_VERSION`、`BUILD_VERSION_CODE` |
| `packages/server/test/version-code.spec.ts` | 断言的 `version` / `versionCode` |
| `packages/server/src/ota/ota-sources.ts` | `RELEASE_TAG`（顶部注释版本可一并更新） |
| `packages/engine/src/config.rs` | `version_code` 默认值 + 测试断言 |
| `packages/engine/src/ipc.rs` | health 测试的 `version` / `version_code` 断言 |
| `README.md` | 第 10 行「当前版本」；历史教训段落保留旧版本号 |

> 注意：代码注释里的 `v2.0.0-aN 起…` 是**功能引入版本**的历史叙述，不要改。

### 步骤 2：构建
```bash
pnpm build          # web + server
pnpm build:engine   # Rust engine release 二进制（必须进 OTA 包）
```

### 步骤 3：测试
```bash
cd packages/engine && cargo test
cd packages/server && npx vitest run
```
全绿才继续。

### 步骤 4：撰写本次更新片段
新建 `docs/releases/<tag>.md`，按第 2 节格式撰写。

### 步骤 5：打包（生成发布契约）
```bash
pnpm release:ota --notes docs/releases/<tag>.md --summary '<一行摘要>'
```
产物在 `dist/ota/<version>/`：`project.b64` `update.sh` `manifest.json`
`RELEASE.md`（= Release body 原文，即 notes 片段）`release-meta.json`（发布契约）；
平台分发包在 `dist/dist-<versionCode>_linux_<arch>.zip`。
脚本会复算 sha256 自检，失败即中止。此步还会更新根目录 `versions.json`。
arm64 二进制需先交叉编译：
`apt-get install -y gcc-aarch64-linux-gnu && rustup target add aarch64-unknown-linux-gnu &&`
`cd packages/engine && CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc cargo build --release --target aarch64-unknown-linux-gnu`。

### 步骤 6：提交并打标签
```bash
git add -A
git commit -m "chore(release): 2.0.0-a<N> / versionCode=<CODE>"
git tag 2.0.0-a<N>
git push origin main
git push origin 2.0.0-a<N>
```
> `versions.json` 的 `releasedAt` 需与提交时间一致；如脚本生成的是 UTC，
> 用 Python 统一改为 `+08:00` 后再提交，保持历史条目口径一致。

### 步骤 7：发布到 GitHub
```bash
node scripts/github-release.mjs           # 自动读 dist/ota/<version>/release-meta.json
# 或指定目录：node scripts/github-release.mjs dist/ota/2.0.0-a<N>
```
脚本依次完成：创建 Release（已存在则同步标题/正文/预发布标记）→ 上传资产（同名先删后传，幂等）→
校验资产齐全 → 校验 raw `versions.json` 的 `latest.versionCode`。任一步失败即抛错。

### 步骤 8：交付后确认
- [ ] Release 页资产齐全（两个 `dist-<CODE>_linux_*.zip` + OTA 三件套）、标题为 `<version> (<CODE>)`、`prerelease` 标记正确
- [ ] `releases/download/<tag>/manifest.json` 可下载且 `versionCode=<CODE>`
- [ ] `raw.githubusercontent.com/.../main/versions.json` 的 `latest` 已是本版
- [ ] `git status` 干净，`git tag --points-at HEAD` 指向本版
- [ ] 工作区 `dist/ota/<version>/` 保留（未入库，仅本地留档）

## 4. 发布契约（release-meta.json）

由 `ota-release.mjs` 生成，`github-release.mjs` 独占消费，字段：

| 字段 | 含义 |
| --- | --- |
| `version` / `versionCode` / `tag` | 版本三元组（`tag` = `version`，不带 `v`） |
| `name` | 标题，固定为 `<version> (<versionCode>)` |
| `bodyFile` | Release body 文件（RELEASE.md）路径 |
| `prerelease` | 是否预发布（由版本后缀自动判定） |
| `assets` | 平台分发包 + OTA 三件套的 name + 本地 path |
| `generatedAt` | 生成时间 |

新增资产种类时只改这里与 `ota-release.mjs` 的 `assets` 数组，发布脚本无需改。

## 5. 信任模型

不使用签名密钥。运行端从 GitHub / gh-proxy 权威域名拉取，靠 manifest 的 sha256
校验内容完整性；`versionCode` 单调递增判断新旧。详见 RELEASE.md 的「部署端配置」段。
