use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

/// 统一错误类型（契约 C5.2）。
///
/// 响应体固定为：
/// ```json
/// {"error":{"code":"validation_failed","message":"...","field":"action","capability":"..."}}
/// ```
/// `field` / `capability` 只在适用时出现；不再有 `200 + ok:false`，也不再有空 body + 4xx。
///
/// 状态码语义（C5.3）：401 未认证 / 403 无权限 / 404 不存在 / 409 冲突 /
/// 410 已下线 / 422 字段值非法 / 501 未实现。
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("未授权")]
    Unauthorized,
    #[error("{0}")]
    Forbidden(String),
    /// 429：附带 Retry-After 秒数
    #[error("{1}")]
    TooManyRequests(u64, String),
    /// 400：请求体结构错误（不能解析、类型不对、未知键）
    #[error("{0}")]
    BadRequest(String),
    /// 422：能解析但字段值非法；`field` 指向具体字段，前端可以直接标红
    #[error("{message}")]
    Validation {
        field: &'static str,
        code: &'static str,
        message: String,
    },
    #[error("{0}")]
    NotFound(String),
    /// 502：回源 / 上游失败（重放等主动发起的请求用）
    #[error("{0}")]
    BadGateway(String),
    #[error("{0}")]
    Conflict(String),
    /// 409：Host 冲突（T04）——错误体多带一个 `conflict: {kind, id, name}`，
    /// 前端可以指名「被谁占着」而不是只给一句「保存失败」。
    #[error("{message}")]
    HostConflict {
        /// 出问题的字段（前端标红的落点）
        field: &'static str,
        /// site | page
        kind: &'static str,
        id: i64,
        name: String,
        message: String,
    },
    /// 410：能力已下线，message 里带迁移指引（§10）
    #[error("{message}")]
    Gone {
        capability: &'static str,
        message: String,
    },
    /// 501：能力未实现。空实现一律走这里，不许返回假成功（C1.5）
    #[error("能力 {capability} 未实现")]
    NotImplemented { capability: &'static str },
    #[error("内部错误：{0}")]
    Internal(String),
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    /// 字段级校验失败（C3.3：保存期拒绝，字段级错误码）。
    pub fn invalid(field: &'static str, code: &'static str, message: impl Into<String>) -> Self {
        AppError::Validation {
            field,
            code,
            message: message.into(),
        }
    }

    /// Host 冲突（T04）：`kind` 是占用者的种类（site / page），`id`/`name` 指名占用者。
    pub fn host_conflict(
        field: &'static str,
        kind: &'static str,
        id: i64,
        name: &str,
        message: impl Into<String>,
    ) -> Self {
        AppError::HostConflict {
            field,
            kind,
            id,
            name: name.to_string(),
            message: message.into(),
        }
    }

    fn parts(&self) -> (StatusCode, &'static str, String, Option<&str>, Option<&str>) {
        match self {
            AppError::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                self.to_string(),
                None,
                None,
            ),
            AppError::Forbidden(m) => (StatusCode::FORBIDDEN, "forbidden", m.clone(), None, None),
            AppError::TooManyRequests(_, m) => (
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_requests",
                m.clone(),
                None,
                None,
            ),
            AppError::BadRequest(m) => (
                StatusCode::BAD_REQUEST,
                "bad_request",
                m.clone(),
                None,
                None,
            ),
            AppError::Validation {
                field,
                code,
                message,
            } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                code,
                message.clone(),
                Some(*field),
                None,
            ),
            AppError::NotFound(m) => (StatusCode::NOT_FOUND, "not_found", m.clone(), None, None),
            AppError::BadGateway(m) => (
                StatusCode::BAD_GATEWAY,
                "bad_gateway",
                m.clone(),
                None,
                None,
            ),
            AppError::Conflict(m) => (StatusCode::CONFLICT, "conflict", m.clone(), None, None),
            AppError::HostConflict {
                field,
                message,
                ..
            } => (
                StatusCode::CONFLICT,
                "host_conflict",
                message.clone(),
                Some(*field),
                None,
            ),
            AppError::Gone {
                capability,
                message,
            } => (
                StatusCode::GONE,
                "gone",
                message.clone(),
                None,
                Some(*capability),
            ),
            AppError::NotImplemented { capability } => (
                StatusCode::NOT_IMPLEMENTED,
                "not_implemented",
                self.to_string(),
                None,
                Some(*capability),
            ),
            AppError::Internal(m) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                m.clone(),
                None,
                None,
            ),
        }
    }
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        let msg = e.to_string();
        if msg.contains("database is locked") || msg.contains("database table is locked") {
            crate::store::note_db_busy();
        }
        AppError::Internal(msg)
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Internal(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Internal(e.to_string())
    }
}

impl From<anyhow::Error> for AppError {
    fn from(e: anyhow::Error) -> Self {
        AppError::Internal(format!("{e:#}"))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, code, msg, field, capability) = self.parts();
        if status == StatusCode::INTERNAL_SERVER_ERROR {
            tracing::error!(error = %msg, "请求处理失败");
        }
        let mut err = serde_json::Map::new();
        err.insert("code".into(), json!(code));
        err.insert("message".into(), json!(msg));
        if let Some(field) = field {
            err.insert("field".into(), json!(field));
        }
        if let Some(capability) = capability {
            err.insert("capability".into(), json!(capability));
        }
        // Host 冲突：把占用者一起给出来，前端能直接写「已被站点 demo(#3) 占用」
        if let AppError::HostConflict { kind, id, name, .. } = &self {
            err.insert(
                "conflict".into(),
                json!({ "kind": kind, "id": id, "name": name }),
            );
        }
        let mut resp = (status, Json(json!({ "error": err }))).into_response();
        if let AppError::TooManyRequests(secs, _) = &self {
            if let Ok(v) = axum::http::HeaderValue::from_str(&secs.to_string()) {
                resp.headers_mut()
                    .insert(axum::http::header::RETRY_AFTER, v);
            }
        }
        resp
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(err: AppError) -> StatusCode {
        err.into_response().status()
    }

    #[test]
    fn status_codes_follow_c5_3() {
        assert_eq!(body(AppError::Unauthorized), StatusCode::UNAUTHORIZED);
        assert_eq!(body(AppError::Forbidden("x".into())), StatusCode::FORBIDDEN);
        assert_eq!(
            body(AppError::invalid("action", "invalid_action", "动作不支持")),
            StatusCode::UNPROCESSABLE_ENTITY,
            "字段值非法必须是 422，不能用 200 掩盖"
        );
        assert_eq!(
            body(AppError::NotImplemented {
                capability: "rule.rewrite.steps"
            }),
            StatusCode::NOT_IMPLEMENTED,
            "未实现必须 501（C1.5）"
        );
        assert_eq!(
            body(AppError::Gone {
                capability: "rule.rewrite.steps",
                message: "见迁移指引".into()
            }),
            StatusCode::GONE
        );
    }
}
