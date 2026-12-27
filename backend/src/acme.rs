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
        if !url.starts_with("http") {
            return Err("directoryUrl 必须是 http(s) URL".into());
        }
    }
    Ok(())
}

/// 发起签发：入参校验通过后 spawn 后台任务，立即返回 202。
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
                tracing::warn!("ACME 签发失败（{domain}）：{e}");
                set_status(&task, "failed", &domain, &format!("签发失败：{e}"));
            }
        }
    });
    Ok((StatusCode::ACCEPTED, Json(status_json(&st))))
}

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

    // 1) 账户：凭据落 data/acme/account.json，复用而不是每次注册
    let acme_dir = st.cfg.data_dir.join("acme");
    tokio::fs::create_dir_all(&acme_dir).await?;
    let cred_path = acme_dir.join("account.json");
    let http: Box<dyn instant_acme::HttpClient> = Box::new(PlainHttpClient(reqwest::Client::new()));
    let account = if cred_path.exists() {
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
