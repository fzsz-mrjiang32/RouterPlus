//! Let's Encrypt ACME 签发（ADR 0007 / issue #18）。
//!
//! ACME v2 + HTTP-01：`/.well-known/acme-challenge/{token}` 由数据面直接应答
//! （封禁闸门之前，校验器不能被误伤）。签发是后台任务，状态进
//! `st.acme_status`，成功后证书走既有 `certs` 表落库并热重载 TLS。

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

use crate::models::AcmeRenewal;
use crate::state::AppState;

/// Let's Encrypt 生产环境；测试与预发显式传 staging / 本地假服务器。
pub const DEFAULT_DIRECTORY: &str = "https://acme-v02.api.letsencrypt.org/directory";
const RENEW_BEFORE_SECS: i64 = 30 * 24 * 60 * 60;
const RENEW_POLL_SECS: u64 = 60 * 60;

#[derive(Debug, Deserialize, utoipa::ToSchema)]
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

/// 验证入参；非法直接 422。
fn validate(input: &AcmeInput) -> Result<(), String> {
    let domain = input.domain.trim().to_ascii_lowercase();
    if domain.is_empty() || domain.len() > 253 {
        return Err("domain 不能为空且不能超过 253 字符".into());
    }
    // 不含端口、不含路径；允许通配符交给 ACME 服务器自己拒绝（HTTP-01 不支持通配）
    if domain.contains('/') || domain.contains(':') || domain.contains(' ') {
        return Err(format!("`{}` 不是合法的域名", input.domain));
    }
    let email = input.email.trim();
    if !email.contains('@') || email.len() < 6 {
        return Err("email 必须是合法的邮箱".into());
    }
    if let Some(url) =
        (!input.directory_url.trim().is_empty()).then_some(input.directory_url.trim())
    {
        let parsed = reqwest::Url::parse(url);
        if !parsed
            .as_ref()
            .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
        {
            return Err("directoryUrl 必须是 http(s) URL".into());
        }
    }
    Ok(())
}

/// 发起签发：入参校验通过后 spawn 后台任务，立即返回 202。
#[utoipa::path(
    operation_id = "start_acme_issue",
    post,
    path = "/api/certs/acme",
    tag = "certs",
    request_body = AcmeInput,
    responses(
        (status = 202, body = AcmeStatus),
        (status = 422, description = "Invalid ACME request")
    )
)]
pub async fn start_issue(
    State(st): State<Arc<AppState>>,
    Json(input): Json<AcmeInput>,
) -> crate::error::AppResult<(StatusCode, Json<Value>)> {
    if let Err(e) = validate(&input) {
        return Err(crate::error::AppError::invalid(
            "domain",
            "invalid_value",
            e,
        ));
    }
    let domain = input.domain.trim().to_ascii_lowercase();
    let guard = st
        .acme_issuance_lock
        .clone()
        .try_lock_owned()
        .map_err(|_| {
            crate::error::AppError::invalid(
                "domain",
                "invalid_value",
                "已有 ACME 签发或续期任务在运行，请稍后重试",
            )
        })?;
    set_status(&st, "running", &domain, "已提交，正在连接 ACME 服务器");
    let task = st.clone();
    tokio::spawn(async move {
        let _guard = guard;
        match issue(&task, &input).await {
            Ok(cert) => set_status(
                &task,
                "ok",
                &domain,
                &format!("签发成功：证书 #{} 已启用 TLS", cert.id),
            ),
            Err(e) => {
                tracing::warn!("ACME 签发失败（{domain}）：{e}");
                set_status(&task, "failed", &domain, &format!("签发失败：{e}"));
            }
        }
    });
    Ok((StatusCode::ACCEPTED, Json(status_json(&st))))
}

/// 当前签发状态（需登录）。
#[utoipa::path(
    operation_id = "get_acme_status",
    get,
    path = "/api/certs/acme",
    tag = "certs",
    responses((status = 200, body = AcmeStatus))
)]
pub async fn status(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(status_json(&st))
}

/// 自动续期队列状态（需登录）；不返回账户邮箱、目录 URL 或私钥。
#[utoipa::path(
    operation_id = "list_acme_renewals",
    get,
    path = "/api/certs/acme/renewals",
    tag = "certs",
    responses((status = 200, body = Vec<AcmeRenewal>))
)]
pub async fn renewals(
    State(st): State<Arc<AppState>>,
) -> crate::error::AppResult<Json<Vec<AcmeRenewal>>> {
    Ok(Json(crate::store::list_acme_renewals(&st.db).await?))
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

#[derive(Clone, Debug, Default, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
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

/// 每小时检查一次；证书剩余 30 天时开始续期。
pub fn spawn_renewal_worker(st: Arc<AppState>) {
    tokio::spawn(async move {
        if let Err(e) = crate::store::recover_interrupted_acme_renewals(&st.db).await {
            tracing::error!("恢复中断的 ACME 续期状态失败：{e}");
        }
        if let Err(e) = renew_due(&st, crate::store::now()).await {
            tracing::error!("ACME 启动续期扫描失败：{e}");
        }
        let mut interval = tokio::time::interval(Duration::from_secs(RENEW_POLL_SECS));
        loop {
            interval.tick().await;
            if let Err(e) = renew_due(&st, crate::store::now()).await {
                tracing::error!("ACME 自动续期扫描失败：{e}");
            }
        }
    });
}

/// 执行当前到期窗口内可重试的续期任务；公开给集成测试使用。
pub async fn renew_due(st: &Arc<AppState>, now: i64) -> anyhow::Result<()> {
    let due =
        crate::store::due_acme_renewals(&st.db, now.saturating_add(RENEW_BEFORE_SECS), now).await?;
    for renewal in due {
        let Ok(_guard) = st.acme_issuance_lock.clone().try_lock_owned() else {
            break;
        };
        let input = AcmeInput {
            domain: renewal.domain.clone(),
            email: renewal.email.clone(),
            directory_url: renewal.directory_url.clone(),
        };
        set_status(
            st,
            "running",
            &renewal.domain,
            "证书进入续期窗口，正在自动续期",
        );
        crate::store::mark_acme_renewal_running(&st.db, &renewal.domain).await?;
        match issue(st, &input).await {
            Ok(cert) => set_status(
                st,
                "ok",
                &renewal.domain,
                &format!("自动续期成功：证书 #{} 已启用 TLS", cert.id),
            ),
            Err(e) => {
                let attempts = renewal.attempts.saturating_add(1);
                let exponent = attempts.saturating_sub(1).clamp(0, 5) as u32;
                let retry_delay = 3600_i64.saturating_mul(1_i64 << exponent).min(24 * 3600);
                let message = format!("自动续期失败；保留当前证书并将在退避后重试：{e}");
                crate::store::fail_acme_renewal(
                    &st.db,
                    &renewal.domain,
                    attempts,
                    now.saturating_add(retry_delay),
                    &message,
                )
                .await?;
                tracing::warn!("ACME 自动续期失败（{}）：{e}", renewal.domain);
                set_status(st, "failed", &renewal.domain, &message);
            }
        }
    }
    Ok(())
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

    // 1) 账户：凭据落 data/acme/account.json，复用而不是每次注册
    let acme_dir = st.cfg.data_dir.join("acme");
    tokio::fs::create_dir_all(&acme_dir).await?;
    let cred_path = account_path(&acme_dir, &directory);
    let http: Box<dyn instant_acme::HttpClient> = Box::new(PlainHttpClient(reqwest::Client::new()));
    let account = if cred_path.exists() {
        let stored = tokio::fs::read_to_string(&cred_path).await?;
        let raw = st.keyring.decrypt(&stored);
        if !stored.starts_with("enc:v1:") {
            write_account_credentials(&cred_path, &st.keyring, &raw).await?;
        }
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
        write_account_credentials(&cred_path, &st.keyring, &serde_json::to_string(&creds)?).await?;
        account
    };

    // 2) 订单 + 注册 HTTP-01 挑战（token → key_authorization 进数据面）
    let mut order = account
        .new_order(&NewOrder::new(&[Identifier::Dns(domain.clone())]))
        .await?;
    let mut registered = Vec::new();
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
        registered.push(token);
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
    st.acme_challenges.store(Arc::new({
        let mut m = st.acme_challenges.load().as_ref().clone();
        for t in &registered {
            m.remove(t);
        }
        m
    }));

    // 5) 落库 + 热重载
    let expires_at = cert_not_after(&cert_pem)?;
    let cert = crate::store::save_acme_certificate(
        &st.db,
        &st.keyring,
        &crate::store::AcmeRenewalConfig {
            domain: domain.clone(),
            email: input.email.trim().to_string(),
            directory_url: directory,
            cert_id: 0,
            attempts: 0,
        },
        &cert_pem,
        &key_pem,
        expires_at,
    )
    .await?;
    st.reload_tls().await?;
    Ok(cert)
}

fn account_path(acme_dir: &std::path::Path, directory: &str) -> std::path::PathBuf {
    if directory == DEFAULT_DIRECTORY {
        return acme_dir.join("account.json");
    }
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(directory.as_bytes());
    let suffix: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    acme_dir.join(format!("account-{suffix}.json"))
}

async fn write_account_credentials(
    path: &std::path::Path,
    keyring: &crate::crypto::Keyring,
    credentials: &str,
) -> anyhow::Result<()> {
    tokio::fs::write(path, keyring.encrypt(credentials)).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    }
    Ok(())
}

/// 从证书链第一张读 not_after（Unix 秒）；解析不了不影响落库。
fn cert_not_after(cert_pem: &str) -> anyhow::Result<i64> {
    let first = cert_pem
        .split_once("-----BEGIN CERTIFICATE-----")
        .map(|(_, rest)| rest)
        .ok_or_else(|| anyhow::anyhow!("证书链里没有 PEM 证书"))?
        .split_once("-----END CERTIFICATE-----")
        .map(|(body, _)| body)
        .ok_or_else(|| anyhow::anyhow!("证书链里的 PEM 证书不完整"))?;
    let body: String = first.chars().filter(|c| !c.is_whitespace()).collect();
    use base64::Engine;
    let der = base64::engine::general_purpose::STANDARD.decode(body)?;
    use x509_parser::prelude::*;
    let (_, cert) = parse_x509_certificate(&der)?;
    Ok(cert.validity().not_after.timestamp())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_rejects_bad_input() {
        let ok = AcmeInput {
            domain: "example.com".into(),
            email: "ops@example.com".into(),
            directory_url: String::new(),
        };
        assert!(validate(&ok).is_ok());
        for (domain, email) in [
            ("", "a@b.com"),
            ("ex ample.com", "a@b.com"),
            ("x:80", "a@b.com"),
            ("example.com", "nope"),
        ] {
            assert!(
                validate(&AcmeInput {
                    domain: domain.into(),
                    email: email.into(),
                    directory_url: String::new()
                })
                .is_err(),
                "({domain}, {email}) 应被拒绝"
            );
        }
        assert!(validate(&AcmeInput {
            domain: "example.com".into(),
            email: "a@b.com".into(),
            directory_url: "ftp://x".into(),
        })
        .is_err());
    }
}
