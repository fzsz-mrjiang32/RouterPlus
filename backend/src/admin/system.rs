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
// 编译期不变量：version.json 的 version 字段必须非空，/health 与系统信息不能报空版本。
const _: () = assert!(
    crate::const_starts_with(
        include_str!("../../../version.json").as_bytes(),
        b"{\n  \"version\": \"neo-",
    ),
    "version.json 的 version 必须非空且带 neo- 前缀"
);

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
    map.insert("runtime".into(), st.rt().to_json());
    let attack = st.attack.load();
    let mut whitelist = Vec::new();
    for net in &attack.nets {
        whitelist.push(json!(format!("ip:{net}")));
    }
    for path in &attack.paths {
        whitelist.push(json!(format!("path:{path}")));
    }
    map.insert("attackWhitelist".into(), Value::Array(whitelist));
    Ok(Json(Value::Object(map)))
}

/// 保存设置：只接受已知键；全部校验通过后才落库并生效（不会出现「一半生效 + 422」）。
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
            "trafficSampleRate" | "consolePath" | "ui" | "runtime" | "attackWhitelist"
        ) {
            return Err(AppError::BadRequest(format!(
                "未知设置项 `{key}`：可用键：trafficSampleRate、consolePath、ui、runtime、attackWhitelist"
            )));
        }
    }

    // 1) 先校验，全部通过再动运行态。
    let sample_rate = match obj.get("trafficSampleRate") {
        Some(v) => {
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
            Some(rate)
        }
        None => None,
    };
    let console_path = match obj.get("consolePath") {
        Some(v) => {
            let raw = v
                .as_str()
                .ok_or_else(|| AppError::invalid("consolePath", "invalid_value", "必须是字符串"))?;
            Some(
                crate::config::validate_console_path(raw)
                    .map_err(|e| AppError::invalid("consolePath", "invalid_value", e))?,
            )
        }
        None => None,
    };
    if let Some(v) = obj.get("ui") {
        if !v.is_object() {
            return Err(AppError::invalid(
                "ui",
                "invalid_value",
                "ui 必须是 JSON 对象",
            ));
        }
    }
    // 运行期参数：合并成完整快照再校验（任一字段非法整体拒绝）。
    let runtime_next = match obj.get("runtime") {
        Some(v) => Some((v, st.rt().merge_json(v)?)),
        None => None,
    };
    // Under Attack 白名单：整组校验（ip: / path:），非法条目不落库。
    let whitelist_next: Option<Vec<(String, String)>> = match obj.get("attackWhitelist") {
        Some(Value::Array(items)) => {
            let raw: Vec<String> = items
                .iter()
                .map(|v| {
                    v.as_str().map(str::to_string).ok_or_else(|| {
                        AppError::invalid(
                            "attackWhitelist",
                            "invalid_value",
                            "白名单每项必须是字符串，例如 ip:10.0.0.0/8 或 path:/assets",
                        )
                    })
                })
                .collect::<AppResult<_>>()?;
            Some(
                crate::attack::validate_whitelist(&raw)
                    .map_err(|e| AppError::invalid("attackWhitelist", "invalid_value", e))?,
            )
        }
        Some(_) => {
            return Err(AppError::invalid(
                "attackWhitelist",
                "invalid_value",
                "必须是字符串数组",
            ))
        }
        None => None,
    };

    // 2) 落库：运行参数按字段 upsert，界面偏好照旧整块写 settings。
    if let Some((patch, next)) = &runtime_next {
        let canonical = next.to_json();
        let keys = patch
            .as_object()
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        let entries: Vec<(String, Value)> = keys
            .into_iter()
            .filter_map(|k| canonical.get(&k).map(|v| (k, v.clone())))
            .collect();
        store::save_runtime_cfg(&st.db, &entries).await?;
    }
    if let Some(entries) = &whitelist_next {
        store::replace_attack_whitelist(&st.db, entries).await?;
    }
    let mut saved = match store::get_setting(&st.db, "all").await? {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    for (k, v) in obj {
        match k.as_str() {
            "trafficSampleRate" | "ui" => {
                saved.insert(k.clone(), v.clone());
            }
            // runtime 单独一张表（带 updated_at），不进 settings 这个 JSON 大对象
            "runtime" => {}
            "consolePath" => {
                if let Some(path) = &console_path {
                    saved.insert(k.clone(), json!(path));
                }
            }
            _ => {}
        }
    }
    store::set_setting(&st.db, "all", &Value::Object(saved)).await?;

    // 3) 生效：换快照 / 采样率 / 控制台前缀。
    if let Some(rate) = sample_rate {
        st.sample_rate.store(rate.to_bits(), Ordering::Relaxed);
    }
    if let Some(path) = console_path {
        if path.as_str() != st.console_path.load().as_str() {
            st.console_path.store(Arc::new(path));
        }
    }
    let runtime_changed = runtime_next.is_some();
    if let Some((_, next)) = runtime_next {
        st.set_runtime(next);
    }
    if runtime_changed || whitelist_next.is_some() {
        st.reload_attack().await?;
    }
    get_settings(State(st)).await
}

#[utoipa::path(operation_id = "clear_cache", post, path = "/api/cache/clear", tag = "settings", responses((status = 200, description = "已清理条数")))]
pub async fn clear_cache(State(st): State<Arc<AppState>>) -> Json<Value> {
    let cleared = st.cache.clear();
    Json(json!({ "cleared": cleared }))
}
