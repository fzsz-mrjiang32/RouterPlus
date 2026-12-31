//! Let's Encrypt ACME 签发（ADR 0007 / issue #18）。
//!
//! ACME v2 + HTTP-01：`/.well-known/acme-challenge/{token}` 由数据面直接应答
//! （封禁闸门之前，校验器不能被误伤）。签发是后台任务，状态进
//! `st.acme_status`，成功后证书走既有 `certs` 表落库并热重载 TLS。

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::state::AppState;

/// Let's Encrypt 生产环境；测试与预发显式传 staging / 本地假服务器。
pub const DEFAULT_DIRECTORY: &str = "https://acme-v02.api.letsencrypt.org/directory";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcmeInput {
    /// 要签发的主域名（小写 Host，不含端口）
    pub domain: String,
    /// 联系邮箱（Let's Encrypt 要求，到期提醒也发这里）
    pub email: String,
    /// ACME directory URL；留空 = Let's Encrypt 生产环境
    #[serde(default)]
    pub directory_url: String,
}

/// 内存里的 HTTP-01 挑战表：token → key_authorization。
/// 挑战有效期只有订单生命周期，进程重启即清空（重启后重新发起签发即可）。
pub type ChallengeMap = HashMap<String, String>;

/// 支持 http:// 的 ACME 传输层：instant-acme 自带的 client 只收 https，
/// 本地 staging / 假服务器 / 内网 ACME 都是 http，必须自己注入（ADR 0007）。
struct PlainHttpClient(reqwest::Client);

impl instant_acme::HttpClient for PlainHttpClient {
    fn request(
        &self,
        req: hyper::Request<instant_acme::BodyWrapper<bytes::Bytes>>,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<instant_acme::BytesResponse, instant_acme::Error>,
                > + Send,
        >,
    > {
        let client = self.0.clone();
        Box::pin(async move {
            let (parts, body) = req.into_parts();
            // BodyWrapper<Bytes> 的 collect 错误是 Infallible
            let bytes = http_body_util::BodyExt::collect(body)
                .await
                .expect("BodyWrapper<Bytes> 不会出错")
                .to_bytes();
            // reqwest::Method 就是 http::Method 的 re-export，直接用
            let method = parts.method;
            let method_name = method.as_str().to_string();
            let mut rq = client.request(method, format!("{}", parts.uri)).header(
                "user-agent",
                concat!("routerplus/", env!("CARGO_PKG_VERSION")),
            );
            for (k, v) in parts.headers.iter() {
                if let Ok(val) = v.to_str() {
                    rq = rq.header(k.as_str(), val);
                }
            }
            let rsp = rq.body(bytes).send().await;
            if let Ok(r) = &rsp {
                tracing::debug!("ACME {} {} -> {}", method_name, parts.uri, r.status());
            }
            let rsp = rsp.map_err(|e| instant_acme::Error::Other(Box::new(e)))?;
            let mut builder = hyper::Response::builder().status(
                hyper::StatusCode::from_u16(rsp.status().as_u16())
                    .map_err(|e| instant_acme::Error::Other(Box::new(e)))?,
            );
            {
                let h = builder.headers_mut().expect("builder headers");
                for (k, v) in rsp.headers().iter() {
                    h.append(
                        hyper::header::HeaderName::from_bytes(k.as_str().as_bytes())
                            .map_err(|e| instant_acme::Error::Other(Box::new(e)))?,
                        hyper::header::HeaderValue::from_bytes(v.as_bytes())
                            .map_err(|e| instant_acme::Error::Other(Box::new(e)))?,
                    );
                }
            }
            let (rsp_parts, _) = builder
                .body(())
                .map_err(|e| instant_acme::Error::Other(Box::new(e)))?
                .into_parts();
            let body = rsp
                .bytes()
                .await
                .map_err(|e| instant_acme::Error::Other(Box::new(e)))?;
            Ok(instant_acme::BytesResponse {
                parts: rsp_parts,
                body: Box::new(body),
            })
        })
    }
}

/// 验证入参；非法直接给出字段级 422。
///
/// `allow_private` 来自 `rp.toml` 的 `acme_allow_private_directory`（默认 false）：
/// 开着它等于允许认证用户把 ACME 客户端指向内网（S-05 的 SSRF），只有本地
/// staging / 内网 ACME 服务才需要。
async fn validate(input: &AcmeInput, allow_private: bool) -> crate::error::AppResult<()> {
    let domain = input.domain.trim().to_ascii_lowercase();
    if domain.is_empty() || domain.len() > 253 {
        return Err(crate::error::AppError::invalid(
            "domain",
            "invalid_value",
            "domain 不能为空且不能超过 253 字符",
        ));
    }
    // 不含端口、不含路径；允许通配符交给 ACME 服务器自己拒绝（HTTP-01 不支持通配）
    if domain.contains('/') || domain.contains(':') || domain.contains(' ') {
        return Err(crate::error::AppError::invalid(
            "domain",
            "invalid_value",
            format!("`{}` 不是合法的域名", input.domain),
        ));
    }
    let email = input.email.trim();
    if !email.contains('@') || email.len() < 6 {
        return Err(crate::error::AppError::invalid(
            "email",
            "invalid_value",
            "email 必须是合法的邮箱",
        ));
    }
    if let Some(url) =
        (!input.directory_url.trim().is_empty()).then_some(input.directory_url.trim())
    {
        check_directory_url(url, allow_private)
            .await
            .map_err(|e| crate::error::AppError::invalid("directoryUrl", "invalid_value", e))?;
    }
    Ok(())
}

/// `directoryUrl` 的白名单校验：scheme 只能是 http(s)，主机解析出的**所有** IP
/// 必须落在公网段。解析放在这里（点击签发时）做一次，`issue` 里连接前再做一次，
/// 尽量压缩 DNS rebinding 的窗口。
async fn check_directory_url(url: &str, allow_private: bool) -> Result<(), String> {
    let parsed: reqwest::Url = url
        .parse()
        .map_err(|_| format!("`{url}` 不是合法的 URL（要写成 http(s)://主机/路径）"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "directoryUrl 只能是 http 或 https，收到的是 `{}`",
            parsed.scheme()
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "directoryUrl 缺少主机名".to_string())?;
    // IPv6 字面量在 URL 里带方括号（`[::1]`），解析前先摘掉，否则 lookup_host 认不出来
    let bare_host = host.trim_matches(['[', ']']);
    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs: Vec<std::net::IpAddr> = tokio::net::lookup_host((bare_host, port))
        .await
        .map_err(|e| format!("域名 `{host}` 解析失败：{e}"))?
        .map(|s| s.ip())
        .collect();
    if addrs.is_empty() {
        return Err(format!("域名 `{host}` 没有解析到任何地址"));
    }
    if allow_private {
        return Ok(());
    }
    for addr in addrs {
        if !is_public_ip(addr) {
            return Err(format!(
                "`{url}` 解析到 {addr}，这是内网/环回/链路本地地址；这台机器不允许把 ACME 请求发到内网（确需本地 staging 请在 rp.toml 里设 acme_allow_private_directory = true）"
            ));
        }
    }
    Ok(())
}

/// 这个 IP 是不是公网地址：拒绝环回、私有、链路本地、组播、未指定、广播与各方保留段。
fn is_public_ip(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    if ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || ip.is_unspecified()
    {
        return false;
    }
    // std 里还没有稳定版的「保留段」判定，这里显式列出常用几段：
    // 100.64.0.0/10 运营商级 NAT、198.18.0.0/15 基准测试、192.0.0.0/24 IETF 协议分配、
    // 240.0.0.0/4 保留（含广播地址）
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        return false;
    }
    if o[0] == 198 && (18..=19).contains(&o[1]) {
        return false;
    }
    if o[0] == 192 && o[1] == 0 && o[2] == 0 {
        return false;
    }
    o[0] < 240
}

fn is_public_v6(ip: std::net::Ipv6Addr) -> bool {
    if ip.is_loopback()
        || ip.is_unicast_link_local()
        || ip.is_multicast()
        || ip.is_unspecified()
        || ip.is_unique_local()
    {
        return false;
    }
    // 文档/基准测试/保留段之外，还要挡住「IPv4 映射」形式的内网地址
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    true
}

/// 发起签发：入参校验通过后 spawn 后台任务，立即返回 202。
///
/// 只有管理员能发起（S-17）：签发过程会让这台机器主动去连用户给的地址，
/// `certs:write` 的 API Key 不应该有这个能力。
pub async fn start_issue(
    State(st): State<Arc<AppState>>,
    Extension(user): Extension<crate::admin::AuthUser>,
    Json(input): Json<AcmeInput>,
) -> crate::error::AppResult<(StatusCode, Json<Value>)> {
    crate::admin::ensure_admin(&user)?;
    validate(&input, st.cfg.acme_allow_private_directory).await?;
    let domain = input.domain.trim().to_ascii_lowercase();
    let (cur_state, cur_domain) = {
        let s = st.acme_status.load();
        (s.state.clone(), s.domain.clone())
    };
    if cur_state == "running" {
        return Err(crate::error::AppError::invalid(
            "domain",
            "invalid_value",
            format!("已有签发任务在跑（{cur_domain}）：等它结束或失败后再试"),
        ));
    }
    set_status(&st, "running", &domain, "已提交，正在连接 ACME 服务器");
    let task = st.clone();
    tokio::spawn(async move {
        match issue(&task, &input).await {
            Ok(cert) => set_status(
                &task,
                "ok",
                &domain,
                &format!("签发成功：证书 #{} 已启用 TLS", cert.id),
            ),
            Err(e) => {
                // 底层错误只进日志：错误文本会被回显到状态接口，当成半盲探测的
                // oracle 用（S-05）。界面上的文案是固定的，细节去日志里看。
                tracing::warn!("ACME 签发失败（{domain}）：{e:#}");
                set_status(&task, "failed", &domain, FAILED_MESSAGE);
            }
        }
    });
    Ok((StatusCode::ACCEPTED, Json(status_json(&st))))
}

/// 签发失败时给界面看的固定文案（不透传底层错误字符串）。
const FAILED_MESSAGE: &str = "签发失败，详细原因记在服务端日志里（搜 ACME）";

// 编译期不变量（S-05）：默认 ACME 目录必须走 HTTPS，且对外失败文案不能为空
// （空文案会变成「保存成功但什么都没发生」的假状态）。
const _: () = assert!(
    crate::const_starts_with(DEFAULT_DIRECTORY.as_bytes(), b"https://"),
    "ACME 默认目录必须是 https"
);
const _: () = assert!(!FAILED_MESSAGE.is_empty(), "ACME 失败文案不能为空");

/// 当前签发状态（需登录）。
pub async fn status(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(status_json(&st))
}

fn status_json(st: &Arc<AppState>) -> Value {
    let s = st.acme_status.load();
    json!({
        "state": s.state,
        "domain": s.domain,
        "message": s.message,
        "ts": s.ts,
    })
}

#[derive(Clone, Debug, Default)]
pub struct AcmeStatus {
    pub state: String,
    pub domain: String,
    pub message: String,
    pub ts: i64,
}

fn set_status(st: &Arc<AppState>, state: &str, domain: &str, message: &str) {
    st.acme_status.store(Arc::new(AcmeStatus {
        state: state.into(),
        domain: domain.into(),
        message: message.into(),
        ts: crate::store::now(),
    }));
}

/// 完整签发流程：账户 → 订单 → HTTP-01 → finalize → 落库 → 热重载。
async fn issue(st: &Arc<AppState>, input: &AcmeInput) -> anyhow::Result<crate::models::Cert> {
    use instant_acme::{Account, Identifier, NewAccount, NewOrder};

    let domain = input.domain.trim().to_ascii_lowercase();
    let email = format!("mailto:{}", input.email.trim());
    let directory = if input.directory_url.trim().is_empty() {
        DEFAULT_DIRECTORY.to_string()
    } else {
        input.directory_url.trim().to_string()
    };
    // 连接前再判一次：解析发生在真正要连的时候，能挡住「校验时解析成公网、
    // 连接时解析成内网」的 DNS rebinding 窗口（S-05）。
    check_directory_url(&directory, st.cfg.acme_allow_private_directory)
        .await
        .map_err(|e| anyhow::anyhow!("directoryUrl 校验不通过：{e}"))?;

    // 1) 账户：凭据落 data/acme/account.json，复用而不是每次注册
    let acme_dir = st.cfg.data_dir.join("acme");
    tokio::fs::create_dir_all(&acme_dir).await?;
    let cred_path = acme_dir.join("account.json");
    let http: Box<dyn instant_acme::HttpClient> = Box::new(PlainHttpClient(reqwest::Client::new()));
    let account = if cred_path.exists() {
        // 顺手收紧一次权限：老版本按默认 umask 落盘（一般 0644），别的本机用户读得到
        // ACME 账户私钥（S-15）
        let _ = tighten_secret_perms(&cred_path);
        let raw = tokio::fs::read_to_string(&cred_path).await?;
        let creds: instant_acme::AccountCredentials = serde_json::from_str(&raw)?;
        Account::builder_with_http(http)
            .from_credentials(creds)
            .await
            .map_err(|e| anyhow::anyhow!("恢复 ACME 账户：{e}"))?
    } else {
        let (account, creds) = Account::builder_with_http(http)
            .create(
                &NewAccount {
                    contact: &[email.as_str()],
                    terms_of_service_agreed: true,
                    only_return_existing: false,
                },
                directory.clone(),
                None,
            )
            .await
            .map_err(|e| anyhow::anyhow!("注册 ACME 账户：{e}"))?;
        tokio::fs::write(&cred_path, serde_json::to_string(&creds)?).await?;
        // 账户私钥是长期凭据：只给属主读写（0600，对照 crypto.rs 的 keyring）
        tighten_secret_perms(&cred_path)?;
        account
    };

    // 2) 订单 + 注册 HTTP-01 挑战（token → key_authorization 进数据面）
    let mut order = account
        .new_order(&NewOrder::new(&[Identifier::Dns(domain.clone())]))
        .await?;
    // 挑战 token 的清理走守卫：任何提前返回（poll_ready 失败、finalize 失败…）
    // 都会把注册过的 token 摘掉，而不是留在数据面应答表里（S-16）。
    let mut tokens = ChallengeGuard::new(st);
    let mut authzs = order.authorizations();
    while let Some(authz) = authzs.next().await {
        let mut authz = authz?;
        let token = authz
            .challenges
            .iter()
            .find(|c| c.r#type == instant_acme::ChallengeType::Http01)
            .map(|c| c.token.clone())
            .ok_or_else(|| {
                anyhow::anyhow!("该授权没有 HTTP-01 挑战（通配符域名需要 DNS-01，暂不支持）")
            })?;
        let mut handle = authz
            .challenge(instant_acme::ChallengeType::Http01)
            .ok_or_else(|| anyhow::anyhow!("HTTP-01 挑战句柄拿不到"))?;
        let ka = handle.key_authorization();
        st.acme_challenges.store(Arc::new({
            let mut m = st.acme_challenges.load().as_ref().clone();
            m.insert(token.clone(), ka.as_str().to_string());
            m
        }));
        tokens.track(&token);
        handle.set_ready().await?;
    }

    // 3) 等校验通过 → CSR → finalize → 证书链
    let retries = instant_acme::RetryPolicy::default();
    order.poll_ready(&retries).await?;
    let params = rcgen::CertificateParams::new(vec![domain.clone()])
        .map_err(|e| anyhow::anyhow!("证书参数：{e}"))?;
    let key = rcgen::KeyPair::generate()?;
    let csr = params
        .serialize_request(&key)
        .map_err(|e| anyhow::anyhow!("CSR 生成：{e}"))?;
    order.finalize_csr(csr.der()).await?;
    let cert_pem = order.poll_certificate(&retries).await?;
    let key_pem = key.serialize_pem();

    // 4) 挑战表清理（订单已结束，token 不该再应答）
    tokens.release();

    // 5) 落库 + 热重载
    let expires_at = cert_not_after(&cert_pem).ok();
    let cert = crate::store::insert_cert(
        &st.db,
        &st.keyring,
        &domain,
        &[],
        &cert_pem,
        &key_pem,
        expires_at,
    )
    .await?;
    st.reload_tls().await?;
    Ok(cert)
}

/// `account.json` 的权限：只给属主读写（Unix 上 0600）。非 Unix 平台没有这个
/// 语义，直接跳过（S-15）。
fn tighten_secret_perms(path: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

/// HTTP-01 挑战 token 的守卫：注册的 token 记在这里，离开作用域（正常结束、
/// 提前返回、panic）都会从数据面应答表里摘掉，不会留到进程重启（S-16）。
struct ChallengeGuard<'a> {
    st: &'a Arc<AppState>,
    tokens: Vec<String>,
}

impl<'a> ChallengeGuard<'a> {
    fn new(st: &'a Arc<AppState>) -> Self {
        Self {
            st,
            tokens: Vec::new(),
        }
    }

    /// 登记一个已经放进数据面应答表的 token。
    fn track(&mut self, token: &str) {
        self.tokens.push(token.to_string());
    }

    /// 立刻摘掉所有已登记的 token（订单结束后调用）。
    fn release(&mut self) {
        if self.tokens.is_empty() {
            return;
        }
        let removed = std::mem::take(&mut self.tokens);
        let mut m = self.st.acme_challenges.load().as_ref().clone();
        for t in &removed {
            m.remove(t);
        }
        self.st.acme_challenges.store(Arc::new(m));
    }
}

impl Drop for ChallengeGuard<'_> {
    fn drop(&mut self) {
        self.release();
    }
}

/// 从证书链第一张读 not_after（Unix 秒）；解析不了不影响落库。
fn cert_not_after(cert_pem: &str) -> anyhow::Result<i64> {
    let (first, _) = cert_pem
        .split_once("-----END CERTIFICATE-----")
        .ok_or_else(|| anyhow::anyhow!("证书链里没有 PEM 证书"))?;
    let first = format!("{first}-----END CERTIFICATE-----");
    use x509_parser::prelude::*;
    let (_, cert) = parse_x509_certificate(first.as_bytes())?;
    Ok(cert.validity().not_after.timestamp())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_ip_check_rejects_internal_ranges() {
        for bad in [
            "127.0.0.1",
            "10.0.0.5",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "[::1]",
            "[fc00::1]",
            "[fe80::1]",
            "[::ffff:127.0.0.1]",
        ] {
            let ip: std::net::IpAddr = bad.trim_matches(['[', ']']).parse().unwrap();
            assert!(!is_public_ip(ip), "{bad} 不应被当成公网地址");
        }
        for good in ["1.1.1.1", "93.184.216.34", "[2606:4700:4700::1111]"] {
            let ip: std::net::IpAddr = good.trim_matches(['[', ']']).parse().unwrap();
            assert!(is_public_ip(ip), "{good} 应当是公网地址");
        }
    }

    #[tokio::test]
    async fn validate_rejects_bad_input() {
        let ok = AcmeInput {
            domain: "example.com".into(),
            email: "ops@example.com".into(),
            directory_url: String::new(),
        };
        assert!(validate(&ok, false).await.is_ok());
        for (domain, email) in [
            ("", "a@b.com"),
            ("ex ample.com", "a@b.com"),
            ("x:80", "a@b.com"),
            ("example.com", "nope"),
        ] {
            assert!(
                validate(
                    &AcmeInput {
                        domain: domain.into(),
                        email: email.into(),
                        directory_url: String::new()
                    },
                    false
                )
                .await
                .is_err(),
                "({domain}, {email}) 应被拒绝"
            );
        }
        assert!(
            validate(
                &AcmeInput {
                    domain: "example.com".into(),
                    email: "a@b.com".into(),
                    directory_url: "ftp://x".into(),
                },
                false
            )
            .await
            .is_err(),
            "scheme 白名单只放 http(s)"
        );
    }

    /// S-05：directoryUrl 指向内网/环回一律拒绝，除非配置显式打开
    /// `acme_allow_private_directory`（本地 staging 才需要）。
    #[tokio::test]
    async fn validate_rejects_private_directory_url() {
        for url in [
            "http://127.0.0.1:18099/directory",
            "http://10.0.0.1/directory",
            "http://169.254.169.254/latest/meta-data",
            "https://[::1]/directory",
        ] {
            let input = AcmeInput {
                domain: "example.com".into(),
                email: "a@b.com".into(),
                directory_url: url.into(),
            };
            assert!(
                validate(&input, false).await.is_err(),
                "{url} 是内网地址，默认必须被拒绝"
            );
            assert!(
                validate(&input, true).await.is_ok(),
                "{url} 在 acme_allow_private_directory=true 时可用（本地 staging）"
            );
        }
        // 主机名走解析：本机 hosts 把它指到环回（或解析不出来），两种情况下默认都拒绝
        let by_name = AcmeInput {
            domain: "example.com".into(),
            email: "a@b.com".into(),
            directory_url: "http://localhost:14000/dir".into(),
        };
        assert!(
            validate(&by_name, false).await.is_err(),
            "localhost 不能指向内网 ACME 目录"
        );
    }
}
