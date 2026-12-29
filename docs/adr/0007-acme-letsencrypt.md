# ADR 0007：Let's Encrypt ACME 签发（cert.acme）

状态：implemented（2026-12-24，issue #18）

## 背景

`cert.acme` 因 rewrite 版没有实现被标记 `retired`。生产部署需要自动签发/续期，
否则每 90 天手动换证书不可接受。

## 决策

### 1. ACME v2（RFC 8555）+ HTTP-01，库实现

用 `instant-acme` 做 ACME 客户端（rustls 生态、维护活跃），证书生成复用已有的 `rcgen`。
只支持 **HTTP-01**：数据面本来就在公网上，`/.well-known/acme-challenge/{token}`
由数据面直接应答（在封禁闸门之前——ACME 校验器可能来自任何 IP，挑战路径不能被封禁误伤）。
TLS-ALPN 需要在 TLS 握手里抢应答，复杂度高收益低，刻意不做。

### 2. 触发与状态

- `POST /api/certs/acme`（需登录）：`{domain, email, directoryUrl?}`。
  `directoryUrl` 缺省指向 Let's Encrypt 生产环境，测试可指向 staging 或本地假服务器。
- 签发是**后台任务**（几十秒量级，不能占着控制面连接）：接口立即返回 202，
  状态用 `GET /api/certs/acme` 查询（state: running | ok | failed + message）。
- 成功后证书与私钥走既有 `certs` 表落库（私钥 AES-256-GCM），并热重载 TLS 监听；
  在证书页可见，与手动上传的证书同一条管理路径。

### 3. 账户密钥

ACME 账户凭据按 directory 哈希分文件，使用 `data/keyring.key` 加密存入
`data/acme/account*.json`（兼容并迁移旧 `account.json`），文件权限为 0600；
与 `data/keyring.key`、`routerplus.db` 一样必须备份。账户丢失 = 在 Let's Encrypt
侧失去对该订单的管理权，重新注册即可（不影响已签发证书的续期路径之外的部署）。

### 4. 自动续期

- ACME 管理的证书到期前 30 天进入续期窗口；后台每小时检查一次，启动时也立即检查。
- 同一进程内签发与续期串行执行，避免同一 ACME 账户并发订单。
- 续期元数据（域名、账户联系邮箱、directory、当前证书 ID、状态、失败次数和重试时间）
  持久化在 `acme_renewals`。账户凭据按 directory 隔离保存在 `data/acme/`。
- 失败不删除或覆盖当前证书；下一次重试采用 1h、2h、4h、8h、16h、最多 24h 的退避，
  最近状态可从证书控制台和 `GET /api/certs/acme/renewals` 查看。
- 删除当前 ACME 证书时同时移除对应续期计划。手动上传/自签证书不自动加入续期。

### 5. 沙箱/测试

生产环境不可在沙箱里真连 Let's Encrypt；e2e 用本地假 ACME 服务器（实现 RFC 8555
的最小闭环：directory / newNonce / newAccount / newOrder / authorization / challenge /
finalize / certificate），覆盖「签发 → 落库 → TLS 热重载 → 挑战路径应答」整条链。

## 后果

- `cert.acme`：retired → implemented，e2e：`acme_issues_certificate_via_http01`。
- 迁移：`0020_acme_renewals` 持久化续期计划与重试状态。
- 风险：Let's Encrypt 速率限制（每域名每周 50 张）；续期仅对经 ACME 签发且跟踪的证书生效。
