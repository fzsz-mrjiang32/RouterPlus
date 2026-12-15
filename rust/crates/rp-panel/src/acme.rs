//! ACME 编排层：把 rp-core 的协议核心接到 sqlite（配置/挑战/证书）与 HTTPS 传输。
//!
//! 配置项存在 cluster_state（KV）：
//! - acme.directory / acme.email / acme.accountKey / acme.accountKid / acme.challengeMode(http-01|dns-01)
//! HTTP-01 挑战的 keyAuthorization 存 cluster_state[acme.challenge.<token>]，由引擎 admin 面暴露。
//! 签发成功后证书（含私钥）落 certificate 表，source=acme，并带 acmeOrderUrl。

use crate::PanelState;
use axum::body::Body;
use hyper_rustls::HttpsConnectorBuilder;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rp_core::acme::{self as core, HttpResponse, Transport};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

/// HTTPS 传输实现：ACME 目录大多是 https，构造独立 client。
struct HyperTransport {
    client: Client<hyper_rustls::HttpsConnector<hyper_util::client::legacy::connect::HttpConnector>, Body>,
}

impl Transport for HyperTransport {
    fn request(&self, method: &str, url: &str, headers: &[(String, String)], body: &str) -> Result<HttpResponse, String> {
        // 同步接口：用 tokio 的 block_in_place 在异步上下文中执行；异步运行器为多线程。
        tokio::task::block_in_place(|| {
            let rt = tokio::runtime::Handle::current();
            rt.block_on(async {
                let mut builder = hyper::Request::builder().method(method).uri(url);
                for (k, v) in headers {
                    builder = builder.header(k.as_str(), v.as_str());
                }
                let req = builder.body(Body::from(body.to_string())).map_err(|e| e.to_string())?;
                let resp = self.client.request(req).await.map_err(|e| format!("ACME 请求失败：{e}"))?;
                let status = resp.status().as_u16();
                let mut hs = HashMap::new();
                for (k, v) in resp.headers() {
                    hs.insert(k.as_str().to_ascii_lowercase(), v.to_str().unwrap_or("").to_string());
                }
                let bytes = http_body_util::BodyExt::collect(resp.into_body()).await.map_err(|e| e.to_string())?.to_bytes();
                Ok(HttpResponse { status, headers: hs, body: String::from_utf8_lossy(&bytes).to_string() })
            })
        })
    }
}

fn https_client() -> HyperTransport {
    let https = HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_http1()
        .build();
    HyperTransport { client: Client::builder(TokioExecutor::new()).build(https) }
}

async fn kv_get(st: &Arc<PanelState>, key: &str) -> Result<String, String> {
    let res = st.rpc.call_ok("clusterState.get", json!({"key": key})).await?;
    Ok(res.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string())
}

async fn kv_set(st: &Arc<PanelState>, key: &str, value: &str) -> Result<(), String> {
    st.rpc.call_ok("clusterState.set", json!({"key": key, "value": value})).await?;
    Ok(())
}

/// GraphQL `issueCertificate(domain, altNames, challengeMode?, email?, directory?)`。
/// 返回证书 PEM（明文给前端展示），私钥已落库。
pub async fn handle_issue(st: &Arc<PanelState>, args: &Value) -> Result<Value, String> {
    let domain = args.get("domain").and_then(|v| v.as_str()).unwrap_or("");
    if domain.is_empty() {
        return Err("缺少 domain".into());
    }
    let mut domains = vec![domain.to_string()];
    if let Some(alts) = args.get("altNames").and_then(|v| v.as_array()) {
        for a in alts.iter().filter_map(|v| v.as_str()) {
            if !a.is_empty() && !domains.iter().any(|d| d.eq_ignore_ascii_case(a)) {
                domains.push(a.to_string());
            }
        }
    }
    let directory = {
        let d = args.get("directory").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if d.is_empty() { kv_get(st, "acme.directory").await? } else { d }
    };
    if directory.is_empty() {
        return Err("未配置 ACME 目录（请先设置 acme.directory）".into());
    }
    let email = {
        let e = args.get("email").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if e.is_empty() { kv_get(st, "acme.email").await? } else { e }
    };
    let mode = {
        let m = args.get("challengeMode").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if m.is_empty() { let x = kv_get(st, "acme.challengeMode").await?; if x.is_empty() { "http-01".into() } else { x } } else { m }
    };

    let transport = https_client();
    // 恢复或新建账户密钥（统一用 PEM 保存，客户端从 PEM 构造签名器）
    let saved_key = kv_get(st, "acme.accountKey").await?;
    let saved_kid = kv_get(st, "acme.accountKid").await?;
    let is_new_account = saved_key.is_empty();
    let pem = if is_new_account {
        core::generate_account_key()?.0
    } else {
        saved_key.clone()
    };

    let mut client = core::AcmeClient::from_directory_url(
        &transport, &directory, &pem,
        if saved_kid.is_empty() { None } else { Some(saved_kid.clone()) },
    )?;

    if is_new_account {
        let kid = client.register_account(if email.is_empty() { None } else { Some(&email) })?;
        kv_set(st, "acme.accountKey", &pem).await?;
        kv_set(st, "acme.accountKid", &kid).await?;
    }
    // keyAuthorization 用账户密钥签名，从 PEM 恢复签名器
    let key_pair = core::account_key_from_pem(&pem)?;

    // 下单
    let order = client.new_order(&domains)?;
    let order_url = order.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let authz_urls: Vec<String> = order.get("authorizations").and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();

    // 逐个授权：取 challenge，准备验证材料
    for authz_url in &authz_urls {
        let authz = client.fetch_authorization(authz_url)?;
        if authz.get("status").and_then(|v| v.as_str()) == Some("valid") {
            continue;
        }
        let (challenge_url, token) = core::challenge_of(&authz, &mode)
            .ok_or_else(|| format!("授权中无 {mode} challenge"))?;
        let ka = core::key_authorization(&token, &key_pair);
        if mode == "http-01" {
            // keyAuth 存起来，引擎 admin 面通过 RPC 读取并提供 /.well-known/acme-challenge/<token>
            kv_set(st, &format!("acme.challenge.{token}"), &ka).await?;
        } else {
            // DNS-01：把需要的 TXT 值存起来供用户在面板查看/自动写入
            let txt = core::dns_txt_value(&token, &key_pair);
            kv_set(st, &format!("acme.dns01.{domain}"), &txt).await?;
        }
        client.respond_challenge(&challenge_url)?;
    }

    // 轮询授权完成（HTTP-01 需要引擎已暴露 token；这里轮询 order）
    let mut order = client.poll_order(&order_url, 30, &|| std::thread::sleep(std::time::Duration::from_secs(2)))?;
    if order.get("status").and_then(|v| v.as_str()) == Some("processing") {
        order = client.poll_order(&order_url, 15, &|| std::thread::sleep(std::time::Duration::from_secs(2)))?;
    }

    // 生成 CSR 并 finalize
    let (key_pem, csr_der) = core::generate_csr(&domains)?;
    let finalize_url = order.get("finalize").and_then(|v| v.as_str()).ok_or("订单缺少 finalize URL")?.to_string();
    let finalized = client.finalize(&finalize_url, &csr_der)?;
    let cert_url = finalized.get("certificate").and_then(|v| v.as_str()).ok_or("finalize 响应缺少 certificate URL")?.to_string();
    let cert_pem = client.download_certificate(&cert_url)?;
    let meta = rp_core::tls::parse_cert_pem(&cert_pem)?;

    // 落库
    let record = st.rpc.call_ok("cert.upsert", json!({
        "domain": domain,
        "altNames": domains.iter().skip(1).cloned().collect::<Vec<_>>(),
        "certPem": cert_pem.clone(),
        "keyPem": key_pem,
        "source": "acme",
        "expiresAt": meta.expires_at,
    })).await?;

    Ok(json!({"ok": true, "certPem": cert_pem, "record": record, "domains": domains, "mode": mode}))
}

/// GraphQL `acmeConfig` 查询：返回当前 ACME 配置摘要（不含私钥）。
pub async fn handle_config(st: &Arc<PanelState>) -> Result<Value, String> {
    let directory = kv_get(st, "acme.directory").await?;
    let email = kv_get(st, "acme.email").await?;
    let mode = kv_get(st, "acme.challengeMode").await.unwrap_or_default();
    let mode_str = if mode.is_empty() { "http-01".to_string() } else { mode };
    Ok(json!({
        "directory": directory,
        "email": email,
        "challengeMode": mode_str,
        "hasAccount": !kv_get(st, "acme.accountKid").await?.is_empty(),
    }))
}

/// GraphQL `saveAcmeConfig(directory,email,challengeMode)`。
pub async fn handle_save_config(st: &Arc<PanelState>, args: &Value) -> Result<Value, String> {
    if let Some(v) = args.get("directory").and_then(|v| v.as_str()) {
        kv_set(st, "acme.directory", v).await?;
    }
    if let Some(v) = args.get("email").and_then(|v| v.as_str()) {
        kv_set(st, "acme.email", v).await?;
    }
    if let Some(v) = args.get("challengeMode").and_then(|v| v.as_str()) {
        if v == "http-01" || v == "dns-01" {
            kv_set(st, "acme.challengeMode", v).await?;
        }
    }
    handle_config(st).await
}

/// 续期检查：扫描 30 天内到期的 acme 证书并重新签发。仅供后台定时任务调用。
pub async fn renew_due(st: &Arc<PanelState>) -> Result<usize, String> {
    // 未配置 ACME 目录时跳过（没有签发能力）
    if kv_get(st, "acme.directory").await?.is_empty() {
        return Ok(0);
    }
    let res = st.rpc.call_ok("cert.list", json!({})).await?;
    let items = res.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let now = rp_core::time::now_secs();
    let mut renewed = 0;
    for cert in items {
        if cert.get("source").and_then(|v| v.as_str()) != Some("acme") {
            continue;
        }
        let expires = cert.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
        if expires <= now || expires > now + 30 * 24 * 3600 {
            continue;
        }
        let domain = cert.get("domain").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if domain.is_empty() || domain == "*" {
            continue;
        }
        let mut args = json!({"domain": domain});
        if let Some(alts) = cert.get("altNames").cloned() {
            args["altNames"] = alts;
        }
        match handle_issue(st, &args).await {
            Ok(_) => {
                tracing::info!("ACME 续期成功：{domain}");
                renewed += 1;
            }
            Err(e) => tracing::warn!("ACME 续期失败：{domain}：{e}"),
        }
    }
    Ok(renewed)
}

/// 供引擎 admin 面查询 challenge：由 rp-engine 通过 RPC `acme.challenge.get` 调用。
/// 这里提供 RPC 处理函数（在 sqlite 侧注册，见 service.rs）。
pub fn challenge_rpc_doc() -> &'static str {
    "acme.challenge.get { token } -> { keyAuthorization }"
}
