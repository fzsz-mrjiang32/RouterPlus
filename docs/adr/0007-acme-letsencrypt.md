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

ACME 账户密钥存 `data/acme/account.json`（instant-acme 的凭据序列化），与
`data/keyring.key`、`routerplus.db` 一样必须备份。账户丢失 = 在 Let's Encrypt
侧失去对该订单的管理权，重新注册即可（不影响已签发证书的续期路径之外的部署）。

### 4. 续期

本期只做**按需签发**（点一次签一次）。到期前 30 天自动续期留待后续：状态接口已能
读到 `expires_at`，续期只是把「签发」包进定时器，不引入新的协议面。发布说明里写明。

### 5. 沙箱/测试

生产环境不可在沙箱里真连 Let's Encrypt；e2e 用本地假 ACME 服务器（实现 RFC 8555
的最小闭环：directory / newNonce / newAccount / newOrder / authorization / challenge /
finalize / certificate），覆盖「签发 → 落库 → TLS 热重载 → 挑战路径应答」整条链。

## 后果

- `cert.acme`：retired → implemented，e2e：`acme_issues_certificate_via_http01`。
- 迁移：无（证书走既有 `certs` 表）。
- 风险：Let's Encrypt 速率限制（每域名每周 50 张）——按需签发 + staging 入参足够规避。
