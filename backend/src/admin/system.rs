use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::models::SystemInfo;
use crate::state::AppState;
use crate::store;

/// 产品版本：编译期从仓库根 version.json 注入（改版本号需重新构建）。
fn product_version() -> (String, i64) {
    #[derive(serde::Deserialize)]
    struct V {
        version: String,
        #[serde(default, rename = "versionCode")]
        version_code: i64,
    }
    match serde_json::from_str::<V>(include_str!("../../../version.json")) {
        Ok(v) => (v.version, v.version_code),
        Err(_) => (env!("CARGO_PKG_VERSION").to_string(), 0),
    }
}

/// `/metrics`：Prometheus 文本格式；只读，需要登录或 API Key。
pub async fn metrics(State(st): State<Arc<AppState>>) -> Response {
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )],
        st.metrics.render(),
    )
        .into_response()
}

/// 健康检查：数据面与管理面都挂，返回版本与运行时长。
#[utoipa::path(operation_id = "health", get, path = "/api/health", tag = "system", responses((status = 200, body = SystemInfo)))]
pub async fn health(State(st): State<Arc<AppState>>) -> Json<Value> {
    let (version, code) = product_version();
    Json(json!({
        "ok": true,
        "service": "routerplus",
        "version": version,
        "versionCode": code,
        "uptimeSec": st.uptime_secs(),
    }))
}

#[utoipa::path(operation_id = "system_info", get, path = "/api/system/info", tag = "system", responses((status = 200, body = SystemInfo)))]
pub async fn info(State(st): State<Arc<AppState>>) -> Json<SystemInfo> {
    let (version, version_code) = product_version();
    Json(SystemInfo {
        version,
        version_code,
        listen: st.cfg.listen.clone(),
        tls_listen: st.cfg.tls_listen.clone(),
        admin_listen: st.cfg.admin_listen.clone(),
        data_dir: st.cfg.data_dir.display().to_string(),
        uptime_secs: st.uptime_secs(),
    })
}

/// 读取全部设置（键值 JSON）。
#[utoipa::path(operation_id = "get_settings", get, path = "/api/settings", tag = "settings", responses((status = 200, description = "设置键值对")))]
pub async fn get_settings(State(st): State<Arc<AppState>>) -> AppResult<Json<Value>> {
    let sample = f64::from_bits(st.sample_rate.load(Ordering::Relaxed));
    let mut map = serde_json::Map::new();
    if let Some(Value::Object(saved)) = store::get_setting(&st.db, "all").await? {
        map = saved;
    }
    map.insert("trafficSampleRate".into(), json!(sample));
    map.insert(
        "consolePath".into(),
        json!(st.console_path.load().as_str().to_string()),
    );
    map.insert(
        "captureMaxBytes".into(),
        json!(st
            .capture_max_bytes
            .load(std::sync::atomic::Ordering::Relaxed)),
    );
    Ok(Json(Value::Object(map)))
}

/// 保存设置：只接受已知键，未知键忽略；`trafficSampleRate` 立即生效。
#[utoipa::path(operation_id = "put_settings", put, path = "/api/settings", tag = "settings", responses((status = 200, description = "保存后的全部设置")))]
pub async fn put_settings(
    State(st): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let obj = body
        .as_object()
        .ok_or_else(|| AppError::BadRequest("设置必须是 JSON 对象".into()))?;
    // 未知键一律拒绝：静默忽略会让「保存成功但没生效」变成常态（C3.3 / M1）。
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "trafficSampleRate" | "consolePath" | "ui" | "captureMaxBytes"
        ) {
            return Err(AppError::BadRequest(format!(
                "未知设置项 `{key}`：可用键：trafficSampleRate、consolePath、ui"
            )));
        }
    }
    if let Some(v) = obj.get("trafficSampleRate") {
        let rate = v.as_f64().ok_or_else(|| {
            AppError::invalid("trafficSampleRate", "invalid_value", "必须是 0~1 的数字")
        })?;
        if !(0.0..=1.0).contains(&rate) {
            return Err(AppError::invalid(
                "trafficSampleRate",
                "invalid_value",
                "必须在 0~1 之间",
            ));
        }
        st.sample_rate.store(rate.to_bits(), Ordering::Relaxed);
    }
    if let Some(v) = obj.get("captureMaxBytes") {
        let n = v.as_i64().ok_or_else(|| {
            AppError::invalid("captureMaxBytes", "invalid_value", "必须是整数（字节）")
        })?;
        if !(0..=1_048_576).contains(&n) {
            return Err(AppError::invalid(
                "captureMaxBytes",
                "invalid_value",
                "范围 0–1048576 字节",
            ));
        }
        st.capture_max_bytes
            .store(n as usize, std::sync::atomic::Ordering::Relaxed);
    }
    let mut normalized_console: Option<String> = None;
    if let Some(v) = obj.get("consolePath") {
        let raw = v
            .as_str()
            .ok_or_else(|| AppError::invalid("consolePath", "invalid_value", "必须是字符串"))?;
        let path = crate::config::validate_console_path(raw)
            .map_err(|e| AppError::invalid("consolePath", "invalid_value", e))?;
        if path.as_str() != st.console_path.load().as_str() {
            st.console_path.store(Arc::new(path.clone()));
        }
        normalized_console = Some(path);
    }
    let mut saved = match store::get_setting(&st.db, "all").await? {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    for (k, v) in obj {
        match k.as_str() {
            "trafficSampleRate" => {
                saved.insert(k.clone(), v.clone());
            }
            "captureMaxBytes" => {
                saved.insert(k.clone(), v.clone());
            }
            "ui" => {
                if !v.is_object() {
                    return Err(AppError::invalid(
                        "ui",
                        "invalid_value",
                        "ui 必须是 JSON 对象",
                    ));
                }
                saved.insert(k.clone(), v.clone());
            }
            "consolePath" => {
                saved.insert(
                    k.clone(),
                    json!(normalized_console
                        .clone()
                        .unwrap_or_else(|| v.as_str().unwrap_or_default().to_string())),
                );
            }
            _ => {}
        }
    }
    store::set_setting(&st.db, "all", &Value::Object(saved)).await?;
    get_settings(State(st)).await
}

#[utoipa::path(operation_id = "clear_cache", post, path = "/api/cache/clear", tag = "settings", responses((status = 200, description = "已清理条数")))]
pub async fn clear_cache(State(st): State<Arc<AppState>>) -> Json<Value> {
    let cleared = st.cache.clear();
    Json(json!({ "cleared": cleared }))
}
