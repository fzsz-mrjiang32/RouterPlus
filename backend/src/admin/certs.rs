use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::{AppError, AppResult};
use crate::models::{Cert, CertSelfSigned, CertUpload};
use crate::state::AppState;
use crate::store;
use crate::tls;

#[utoipa::path(operation_id = "list_certs", get, path = "/api/certs", tag = "certs", responses((status = 200, body = Vec<Cert>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Cert>>> {
    Ok(Json(store::list_certs(&st.db).await?))
}

/// 上传证书（PEM）：解析校验通过才入库，入库后热加载到 TLS 监听。
#[utoipa::path(operation_id = "upload_cert", post, path = "/api/certs", tag = "certs", request_body = CertUpload, responses((status = 201, body = Cert)))]
pub async fn upload(
    State(st): State<Arc<AppState>>,
    Json(input): Json<CertUpload>,
) -> AppResult<(StatusCode, Json<Cert>)> {
    let domain = input.domain.trim().to_ascii_lowercase();
    if domain.is_empty() {
        return Err(AppError::invalid("domain", "invalid_domain", "不能为空"));
    }
    tls::parse_certified(&input.cert_pem, &input.key_pem).map_err(|e| {
        AppError::invalid("certPem", "invalid_pem", format!("证书或私钥无法解析：{e}"))
    })?;
    let cert = store::insert_cert(
        &st.db,
        &st.keyring,
        &domain,
        &input.alt_names,
        &input.cert_pem,
        &input.key_pem,
        None,
    )
    .await?;
    st.reload_tls().await?;
    Ok((StatusCode::CREATED, Json(cert)))
}

/// 生成自签证书（含 SAN），用于内网 / 调试。
#[utoipa::path(operation_id = "create_self_signed_cert", post, path = "/api/certs/self-signed", tag = "certs", request_body = CertSelfSigned, responses((status = 201, body = Cert)))]
pub async fn self_signed(
    State(st): State<Arc<AppState>>,
    Json(input): Json<CertSelfSigned>,
) -> AppResult<(StatusCode, Json<Cert>)> {
    let domain = input.domain.trim().to_ascii_lowercase();
    if domain.is_empty() {
        return Err(AppError::invalid("domain", "invalid_domain", "不能为空"));
    }
    let days = input.days.clamp(1, 3650);
    let (cert_pem, key_pem) = tls::self_signed(&domain, &input.alt_names, days)
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let expires_at = store::now() + days * 86400;
    let cert = store::insert_cert(
        &st.db,
        &st.keyring,
        &domain,
        &input.alt_names,
        &cert_pem,
        &key_pem,
        Some(expires_at),
    )
    .await?;
    st.reload_tls().await?;
    Ok((StatusCode::CREATED, Json(cert)))
}

#[utoipa::path(operation_id = "delete_cert", delete, path = "/api/certs/{id}", tag = "certs", params(("id" = i64, Path, description = "证书 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    store::delete_cert(&st.db, id).await?;
    store::remove_acme_renewal_for_cert(&st.db, id).await?;
    st.reload_tls().await?;
    Ok(StatusCode::NO_CONTENT)
}
