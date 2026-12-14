# rpplus CLI

RouterPlus++ 的**设备协议联调工具**，用于对接「设备密钥登录」类服务端协议：登录、保活、状态查询、单点踢线。它不是代理网关的管理客户端——管理网关请用 Web 控制台。

> 这里的接口路径（`user/userLoginByDeviceKey` 等）来自特定服务端协议约定，统一定义在 `src/protocol.ts`，**不可改名**。本工具默认连接自建服务端；连接第三方服务端需对方提供相同协议。

## 安装与运行

```bash
pnpm --filter cli build
node packages/cli/dist/index.js --help
```

二进制入口为 `rpplus`（`package.json` 的 `bin` 字段）；仓库内开发时直接用 `node packages/cli/dist/index.js`。

## 命令

| 命令 | 用途 |
| --- | --- |
| `login` | 以设备 SN 登录，取回 token，可保存为会话文件 |
| `status` | 用会话查询在线状态 |
| `keepalive` | 按间隔轮询保活，Ctrl-C 停止 |
| `logout` | 调用退出管控口令校验，验证 token 是否被服务端接受 |
| `kick` | 以同账号另一台设备登录，触发服务端单点策略使旧设备掉线 |

### 登录

```bash
node packages/cli/dist/index.js login \
  --base https://s.example.com \
  --device-key SN123456 \
  --save ./session.json
```

- `--json-device <file>`：整文件覆盖设备信息模板（缺键用内置占位值补齐）。
- `--extra <file>`：extraInfo 原始 JSON 文件。
- `--crypto plain|hook`：默认 `plain`。`hook` 需设置环境变量 `CRYPTO_HOOK` 指向导出 `encrypt(str)` 的 CommonJS 模块，用于接被测 App 的加密实现。
- `--token-in query|header|none`、`--token-field <name>`：token 的传递方式。**登录时会写入会话文件，后续 `status`/`keepalive` 一律沿用**，避免「登录用 header、查询用 query」导致后续请求鉴权失败。旧会话文件（未记录这两项）默认 `query`/`token`。

### 状态 / 保活

```bash
node packages/cli/dist/index.js status --session ./session.json
node packages/cli/dist/index.js keepalive --session ./session.json --interval 60
```

### 踢线

```bash
node packages/cli/dist/index.js kick \
  --base https://s.example.com \
  --device-key SN_OTHER_DEVICE \
  --no-keepalive
```

`kick` 只是「以同账号另一台设备身份登录」，掉线由服务端单点策略触发，本工具不保证、也不伪造结果。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 通用错误（本地文件 / JSON / 配置等） |
| 2 | 未在响应中定位到 token |
| 3 | 业务失败（服务端 `status !== 200`） |
| 4 | 网络请求连续失败（重试耗尽） |

## 调试

每次 HTTP 请求会写入 `logs/cli-YYYYMMDD.jsonl`（可用 `CLI_LOG_DIR` 覆盖目录），含脱敏后的请求头、表单、响应状态与耗时。请求失败按 1s/2s/4s 指数退避重试 3 次。
