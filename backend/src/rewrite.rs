//! 规则改写步骤链（ADR 0006 / issue #17）。
//!
//! 有序步骤，只对 `action = proxy` 的命中规则生效：请求步骤在缓存与回源之前改请求，
//! 响应步骤在回源返回后、写缓存与压缩前改响应。每一步要么生效、要么在 trace 里给原因，
//! 永不静默失败。
//!
//! 刻意只支持四个目标（req.header / req.path / resp.header / resp.status）：
//! 响应体改写与查询串改写见 ADR 0006 的「刻意不做」清单。

use axum::http::{HeaderMap, StatusCode};

/// 一个改写步骤（保存期校验过的类型化模型；热路径零 JSON 解析）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// 请求头 set / remove
    ReqHeader { op: Op, name: String, value: String },
    /// 路径前缀替换：`match_path` 前缀换成 value
    ReqPath { value: String },
    /// 响应头 set / remove
    RespHeader { op: Op, name: String, value: String },
    /// 覆盖响应状态码
    RespStatus { value: u16 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Set,
    Remove,
}

impl Step {
    /// 人话描述（trace note 用）：应用时形如 `req.header x-a = b`、`req.path /api → /v2`。
    pub fn describe(&self) -> String {
        match self {
            Step::ReqHeader { op, name, value } => match op {
                Op::Set => format!("req.header {name} = {value}"),
                Op::Remove => format!("req.header {name}（移除）"),
            },
            Step::ReqPath { value } => format!("req.path → {value}*"),
            Step::RespHeader { op, name, value } => match op {
                Op::Set => format!("resp.header {name} = {value}"),
                Op::Remove => format!("resp.header {name}（移除）"),
            },
            Step::RespStatus { value } => format!("resp.status → {value}"),
        }
    }
}

const MAX_STEPS: usize = 20;
const MAX_NAME: usize = 128;
const MAX_VALUE: usize = 4096;

/// 逐跳头与框架自管头（ADR 0006 §4）：保存期拒绝 set/remove。
const PROTECTED_REQ: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
];
const PROTECTED_RESP: &[&str] = &[
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    // 内部压缩标记：改它会让压缩统计与实际不符
    "x-compressed",
];

/// 解析 + 校验一步。`match_path` 用于 req.path 的跨字段校验（没有前缀就无从替换）。
fn parse_step(
    raw: &serde_json::Map<String, serde_json::Value>,
    match_path: &str,
) -> Result<Step, String> {
    let target = str_field(raw, "target").unwrap_or_default();
    let op = str_field(raw, "op").unwrap_or_default();
    let name = str_field(raw, "name")
        .unwrap_or_default()
        .trim()
        .to_string();
    let value = str_field(raw, "value")
        .unwrap_or_default()
        .trim()
        .to_string();
    let unknown_target = || {
        format!("未知改写目标 `{target}`：只支持 req.header / req.path / resp.header / resp.status")
    };
    let unknown_op = || format!("未知操作 `{op}`：只支持 set / remove / replacePrefix");

    match target.as_str() {
        "req.header" | "resp.header" => {
            let is_req = target == "req.header";
            if op != "set" && op != "remove" {
                return Err(unknown_op());
            }
            if name.is_empty() {
                return Err(format!("{target} 缺少 `name`"));
            }
            validate_header_name(is_req, &target, &name)?;
            if op == "set" {
                if value.is_empty() {
                    return Err(format!("{target} {name}：set 需要 `value`"));
                }
                if value.len() > MAX_VALUE || value.chars().any(|c| c == '\r' || c == '\n') {
                    return Err(format!(
                        "{target} {name}：value 不能超过 {MAX_VALUE} 字节且不能含换行"
                    ));
                }
            }
            if is_req {
                Ok(Step::ReqHeader {
                    op: op_of(&op),
                    name,
                    value,
                })
            } else {
                Ok(Step::RespHeader {
                    op: op_of(&op),
                    name,
                    value,
                })
            }
        }
        "req.path" => {
            if op != "replacePrefix" {
                return Err(unknown_op());
            }
            if !value.starts_with('/') {
                return Err("req.path.replacePrefix 的 value 必须以 / 开头".into());
            }
            let prefix = match_path.trim();
            if prefix.is_empty() || prefix == "*" {
                return Err(
                    "req.path.replacePrefix 需要规则有路径前缀（match_path 留空或 * 时无从替换）"
                        .into(),
                );
            }
            Ok(Step::ReqPath { value })
        }
        "resp.status" => {
            if op != "set" {
                return Err(unknown_op());
            }
            match value.parse::<u16>() {
                Ok(n) if (100..=599).contains(&n) => Ok(Step::RespStatus { value: n }),
                _ => Err(format!(
                    "resp.status 的 value 必须是 100–599 的整数，收到 `{value}`"
                )),
            }
        }
        _ => Err(unknown_target()),
    }
}

fn op_of(op: &str) -> Op {
    if op == "set" {
        Op::Set
    } else {
        Op::Remove
    }
}

fn str_field(raw: &serde_json::Map<String, serde_json::Value>, key: &str) -> Option<String> {
    raw.get(key).and_then(|v| v.as_str()).map(str::to_string)
}

/// RFC 7230 token 头名 + 受保护名单。
fn validate_header_name(is_req: bool, target: &str, name: &str) -> Result<(), String> {
    if name.len() > MAX_NAME
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(c))
    {
        return Err(format!(
            "{target} `{name}` 不是合法的头名（RFC 7230 token）"
        ));
    }
    let lower = name.to_ascii_lowercase();
    let protected = if is_req {
        PROTECTED_REQ
    } else {
        PROTECTED_RESP
    };
    if protected.contains(&lower.as_str())
        || (lower.starts_with("proxy-") && is_req)
        || (!is_req && lower.starts_with("proxy-"))
    {
        return Err(format!(
            "{target} `{name}` 是逐跳头或框架自管头，不允许改写（ADR 0006 §4）"
        ));
    }
    Ok(())
}

/// 保存期校验：非法就返回带原因的错误（422，field=rewrite）。
/// 空串按空链处理（历史数据兼容），`[]` 是规范写法。
pub fn validate(raw: &str, match_path: &str) -> Result<Vec<Step>, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let list: Vec<serde_json::Value> =
        serde_json::from_str(text).map_err(|e| format!("改写步骤必须是 JSON 数组（{e}）"))?;
    if list.len() > MAX_STEPS {
        return Err(format!("一条规则最多 {MAX_STEPS} 个改写步骤"));
    }
    list.into_iter()
        .enumerate()
        .map(|(i, item)| {
            let obj = item
                .as_object()
                .ok_or_else(|| format!("第 {} 步不是 JSON 对象", i + 1))?;
            parse_step(obj, match_path).map_err(|e| format!("第 {} 步：{e}", i + 1))
        })
        .collect()
}

/// 运行期防御性解析：保存期已经拦过，坏数据直接丢掉整条链（与条件解析同一口径）。
pub fn parse(raw: &str, match_path: &str) -> Vec<Step> {
    validate(raw, match_path).unwrap_or_default()
}

/// 请求步骤的应用结果。
pub struct ReqOutcome {
    /// 替换后的路径；None = 路径没被改
    pub new_path: Option<String>,
    /// 每一步的 trace note（应用 / 跳过 + 原因）
    pub notes: Vec<String>,
    /// 留到响应阶段的步骤
    pub pending: Vec<Step>,
}

/// 应用请求步骤：就地改 headers，返回替换路径与 trace note。
/// `match_path` 是命中规则的路径前缀，`req.path.replacePrefix` 用它算新路径。
pub fn apply_request(
    steps: &[Step],
    path: &str,
    match_path: &str,
    headers: &mut HeaderMap,
) -> ReqOutcome {
    let mut new_path = None;
    let mut notes = Vec::new();
    let mut pending = Vec::new();
    for step in steps {
        match step {
            Step::ReqHeader { op, name, value } => {
                let header_name = match axum::http::HeaderName::try_from(name.as_str()) {
                    Ok(n) => n,
                    Err(_) => {
                        notes.push(format!("{}（跳过：头名非法）", step.describe()));
                        continue;
                    }
                };
                match op {
                    Op::Set => {
                        if let Ok(v) = axum::http::HeaderValue::try_from(value.as_str()) {
                            headers.insert(header_name, v);
                            notes.push(step.describe());
                        } else {
                            notes.push(format!("{}（跳过：值不是合法头值）", step.describe()));
                        }
                    }
                    Op::Remove => {
                        headers.remove(header_name);
                        notes.push(step.describe());
                    }
                }
            }
            Step::ReqPath { value } => {
                if let Some(rest) = path.strip_prefix(match_path) {
                    // 剩余路径自带 `/`，value 去掉尾斜杠避免拼出 `//`
                    let base = value.trim_end_matches('/');
                    new_path = Some(format!("{base}{rest}"));
                    notes.push(format!("req.path {match_path}* → {value}*"));
                } else {
                    notes.push(format!(
                        "{}（跳过：请求路径已不含 `{match_path}` 前缀）",
                        step.describe()
                    ));
                }
            }
            resp_step @ (Step::RespHeader { .. } | Step::RespStatus { .. }) => {
                pending.push(resp_step.clone());
            }
        }
    }
    ReqOutcome {
        new_path,
        notes,
        pending,
    }
}

/// 应用响应步骤：改头与状态码，返回 trace note。
pub fn apply_response(pending: &[Step], resp: &mut axum::response::Response) -> Vec<String> {
    let mut notes = Vec::new();
    for step in pending {
        match step {
            Step::RespHeader { op, name, value } => {
                let header_name = match axum::http::HeaderName::try_from(name.as_str()) {
                    Ok(n) => n,
                    Err(_) => {
                        notes.push(format!("{}（跳过：头名非法）", step.describe()));
                        continue;
                    }
                };
                match op {
                    Op::Set => match axum::http::HeaderValue::try_from(value.as_str()) {
                        Ok(v) => {
                            resp.headers_mut().insert(header_name, v);
                            notes.push(step.describe());
                        }
                        Err(_) => {
                            notes.push(format!("{}（跳过：值不是合法头值）", step.describe()))
                        }
                    },
                    Op::Remove => {
                        resp.headers_mut().remove(header_name);
                        notes.push(step.describe());
                    }
                }
            }
            Step::RespStatus { value } => {
                if let Ok(code) = StatusCode::from_u16(*value) {
                    resp.status_mut().clone_from(&code);
                    notes.push(step.describe());
                } else {
                    notes.push(format!("{}（跳过：状态码非法）", step.describe()));
                }
            }
            Step::ReqHeader { .. } | Step::ReqPath { .. } => {}
        }
    }
    notes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validate_ok(raw: &str, match_path: &str) -> Vec<Step> {
        validate(raw, match_path).unwrap_or_else(|e| panic!("应通过：{e}"))
    }

    fn validate_err(raw: &str, match_path: &str) -> String {
        validate(raw, match_path).unwrap_err()
    }

    #[test]
    fn accepts_the_documented_shapes() {
        let steps = validate_ok(
            r#"[
                {"target":"req.header","op":"set","name":"x-a","value":"b"},
                {"target":"req.header","op":"remove","name":"cookie"},
                {"target":"req.path","op":"replacePrefix","value":"/v2"},
                {"target":"resp.header","op":"remove","name":"server"},
                {"target":"resp.status","op":"set","value":"503"}
            ]"#,
            "/api",
        );
        assert_eq!(steps.len(), 5);
    }

    #[test]
    fn rejects_unknown_target_and_op() {
        assert!(
            validate_err(r#"[{"target":"req.body","op":"set","value":"x"}]"#, "/a")
                .contains("未知改写目标")
        );
        assert!(validate_err(
            r#"[{"target":"req.header","op":"append","name":"x-a","value":"b"}]"#,
            "/a"
        )
        .contains("未知操作"));
    }

    #[test]
    fn rejects_hop_by_hop_and_self_managed_headers() {
        for name in ["host", "content-length", "connection", "proxy-authenticate"] {
            assert!(
                validate_err(
                    &format!(
                        r#"[{{"target":"req.header","op":"set","name":"{name}","value":"x"}}]"#
                    ),
                    "/a"
                )
                .contains("不允许改写"),
                "{name} 应被保护"
            );
        }
        assert!(validate_err(
            r#"[{"target":"resp.header","op":"remove","name":"content-length"}]"#,
            "/a"
        )
        .contains("不允许改写"));
        assert!(validate_err(
            r#"[{"target":"resp.header","op":"set","name":"x-compressed","value":"gzip"}]"#,
            "/a"
        )
        .contains("不允许改写"));
        // cookie / authorization 可以 remove（把凭据挡在内网侧是正当用途）
        validate_ok(
            r#"[{"target":"req.header","op":"remove","name":"authorization"}]"#,
            "/a",
        );
    }

    #[test]
    fn rejects_bad_values_and_prefix() {
        assert!(validate_err(
            r#"[{"target":"req.path","op":"replacePrefix","value":"v2"}]"#,
            "/a"
        )
        .contains("以 / 开头"));
        assert!(validate_err(
            r#"[{"target":"req.path","op":"replacePrefix","value":"/v2"}]"#,
            ""
        )
        .contains("路径前缀"));
        assert!(validate_err(
            r#"[{"target":"req.path","op":"replacePrefix","value":"/v2"}]"#,
            "*"
        )
        .contains("路径前缀"));
        assert!(validate_err(
            r#"[{"target":"resp.status","op":"set","value":"99"}]"#,
            "/a"
        )
        .contains("100–599"));
        assert!(validate_err(
            r#"[{"target":"req.header","op":"set","name":"x-a","value":"a\r\nb"}]"#,
            "/a"
        )
        .contains("换行"));
        assert!(validate_err(
            r#"[{"target":"req.header","op":"set","name":"x a","value":"b"}]"#,
            "/a"
        )
        .contains("头名"));
    }

    #[test]
    fn caps_step_count() {
        let mut raw = String::from("[");
        for i in 0..21 {
            if i > 0 {
                raw.push(',');
            }
            raw.push_str(&format!(
                r#"{{"target":"req.header","op":"remove","name":"x-{i}"}}"#
            ));
        }
        raw.push(']');
        assert!(validate_err(&raw, "/a").contains("最多"));
    }

    #[test]
    fn request_steps_mutate_headers_and_collect_pending() {
        let steps = validate_ok(
            r#"[
                {"target":"req.header","op":"set","name":"x-auth-user","value":"alice"},
                {"target":"req.header","op":"remove","name":"cookie"},
                {"target":"resp.header","op":"remove","name":"server"},
                {"target":"resp.status","op":"set","value":"503"}
            ]"#,
            "/a",
        );
        let mut headers = HeaderMap::new();
        headers.insert("cookie", axum::http::HeaderValue::from_static("a=1"));
        let out = apply_request(&steps, "/api/x", "/api", &mut headers);
        assert_eq!(out.new_path.as_deref(), None);
        assert_eq!(headers.get("x-auth-user").unwrap(), "alice");
        assert!(headers.get("cookie").is_none());
        assert_eq!(out.new_path, None);
        assert_eq!(out.pending.len(), 2);
        assert!(out.notes[0].contains("x-auth-user = alice"));
    }

    #[test]
    fn response_steps_rewrite_status_and_headers() {
        let steps = validate_ok(
            r#"[
                {"target":"resp.header","op":"set","name":"x-mark","value":"rewritten"},
                {"target":"resp.status","op":"set","value":"503"}
            ]"#,
            "/a",
        );
        let mut resp = axum::response::Response::new(axum::body::Body::empty());
        resp.headers_mut()
            .insert("x-mark", axum::http::HeaderValue::from_static("original"));
        let notes = apply_response(&steps, &mut resp);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers().get("x-mark").unwrap(), "rewritten");
        assert_eq!(notes.len(), 2);
    }
}
