# v0.9.9 下载源可选可换

## 背景

OTA 是「一次性、不可中断」的流程：`update.sh` 里 `project.b64` 下载失败就整轮回滚，用户得重来一次。
GitHub Release 直连在国内经常超时（`curl` 默认无限等，脚本里原来给的是 `--max-time 300`，
即最坏要干等 5 分钟才发现失败），而 `deploy.sh` 自己也是从 `raw.githubusercontent.com` 拉的。

## 改动

### 1. `scripts/ota/update.sh`

- 新增交互式选择下载源：有终端时列出「直连 / 各镜像 / 自定义镜像 / 跳过自动」，编号选择，默认跳过。
- 新增自动镜像回退：直连失败（连不上 / 超时 / 5xx）依次换镜像重试，不再一次失败就整轮回滚。
- 下载参数改为 `--connect-timeout 10 --speed-time 20 --speed-limit 1024`：
  10 秒连不上就放弃，20 秒内低于 1KB/s 视为卡死，不再死等 5 分钟。
- sha256 不符时换源重试一次：镜像返回「HTTP 200 的错误页」是真实存在的坑，
  这种情况按内容哈希拦下，而不是解包出一个坏目录。
- 旧客户端兼容路径（未注入 `OTA_PROJECT_SHA256`）也走选定源，取不到再回退直连。

### 2. `scripts/deploy.sh`

- 同样的交互选择，`manifest.json` 与 `update-script` 都走多源下载。
- `curl … | bash` 场景下 stdin 被脚本自身占用，提问改从 `/dev/tty` 读
  （用 `exec {FD}<>/dev/tty` 动态 fd，`exec 3</dev/tty` 在部分环境会 `Bad file descriptor`）。
- 选定的源通过 `OTA_DOWNLOAD_HOST` 透传给 `update.sh`，避免「小文件走镜像、5.7MB 大包又回直连超时」。
- `update-script` 哈希不符同样换源重试一次。

### 3. 服务端 wrapper

`buildOtaWrapperScript()` 注入 `OTA_INTERACTIVE='0'`：后台进程的 stdin/stdout 都重定向到日志文件，
不关掉交互会卡在读终端（或读到 EOF 后行为不确定）。

## 参数

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OTA_MIRROR` | `https://gh-proxy.com/,https://ghfast.top/` | 自动回退的镜像前缀，逗号分隔；`off` 关闭 |
| `OTA_DOWNLOAD_HOST` | 空 | 强制下载主机，跳过提问 |
| `OTA_INTERACTIVE` | 自动判定 | `1` 强制提问，`0` 从不提问 |

## 安全边界（没变的部分）

镜像只是「换个地方取同样的字节」，不参与任何信任决策：

1. `manifest.json` 用内嵌 ed25519 公钥环验签 —— 镜像无法伪造版本号或哈希；
2. `project.b64` 的 sha256 来自**已验签**的 manifest —— 镜像返回错误页/旧缓存会被拦下；
3. 镜像地址进 `curl` 前过白名单 `^https?://[A-Za-z0-9._~:/-]+$`，不允许 `; & $ \` ' " \| < >` 与空格，
   杜绝「用户输入镜像地址」变成命令注入。

## 验证

- 本地假源/假镜像端到端：选镜像、默认自动切换、自定义镜像、非法编号、非法地址、镜像返回 HTML 错误页
  六种分支全部按预期；sha 不符会触发换源并最终校验通过。
- 真实镜像：`gh-proxy.com` 下载 5.7MB `project.b64` 用时 0.6s，sha256 与 manifest 一致。
- 新增 `packages/server/test/ota-download-source.spec.ts`（10 个用例），钉住上述契约。
- 全量：796 passed / 1 skipped（65 个文件），`pnpm build`、`pnpm lint`（0 error）通过。
