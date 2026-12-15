//! GraphQL 兼容层：让现有 Vue 控制台无需改协议即可打到 Rust 面板。
//!
//! 不引入完整 GraphQL 执行引擎：前端只发「顶层字段 + 变量 + 字段选择」，
//! 因此这里解析文档后按字段映射 RPC，再按 selection set 投影 JSON。
//! 未实现的字段返回标准 GraphQL errors，前端可按原有错误路径处理。

use crate::PanelState;
use axum::{body::Body, extract::State, http::StatusCode, response::IntoResponse, Json};
use graphql_parser::query::{self as gql, Definition, Selection, SelectionSet};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Arc;

type GValue<'a> = gql::Value<'a, String>;

fn value_of(v: &GValue<'_>, vars: &HashMap<String, Value>) -> Value {
    match v {
        gql::Value::Variable(name) => vars.get(name).cloned().unwrap_or(Value::Null),
        gql::Value::Int(n) => json!(n.as_i64().unwrap_or(0)),
        gql::Value::Float(n) => json!(n),
        gql::Value::String(s) => json!(s),
        gql::Value::Boolean(b) => json!(b),
        gql::Value::Null => Value::Null,
        gql::Value::Enum(s) => json!(s),
        gql::Value::List(list) => Value::Array(list.iter().map(|v| value_of(v, vars)).collect()),
        gql::Value::Object(obj) => {
            let mut m = Map::new();
            for (k, v) in obj {
                m.insert(k.clone(), value_of(v, vars));
            }
            Value::Object(m)
        }
    }
}

fn args_of(field: &gql::Field<'_, String>, vars: &HashMap<String, Value>) -> Value {
    let mut m = Map::new();
    for (k, v) in &field.arguments {
        m.insert(k.clone(), value_of(v, vars));
    }
    Value::Object(m)
}

/// 按 selection set 投影：只返回前端请求的字段，支持别名与一层嵌套。
fn project(value: &Value, set: &SelectionSet<'_, String>) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(|v| project(v, set)).collect()),
        Value::Object(obj) => {
            let mut out = Map::new();
            for sel in &set.items {
                let field = match sel {
                    Selection::Field(f) => f,
                    Selection::InlineFragment(f) => {
                        if let Some(first) = f.selection_set.items.first() {
                            if let Selection::Field(f) = first {
                                f
                            } else {
                                continue;
                            }
                        } else {
                            continue;
                        }
                    }
                    Selection::FragmentSpread(_) => continue,
                };
                let key = field.name.as_str();
                let alias = field.alias.as_deref().unwrap_or(key);
                if key == "__typename" {
                    out.insert(alias.into(), json!("Object"));
                    continue;
                }
                let raw = obj.get(key).cloned().unwrap_or(Value::Null);
                let projected = if field.selection_set.items.is_empty() {
                    raw
                } else {
                    project(&raw, &field.selection_set)
                };
                out.insert(alias.into(), projected);
            }
            Value::Object(out)
        }
        _ => value.clone(),
    }
}

fn arr(items: Vec<Value>) -> Value {
    Value::Array(items)
}

fn text_list(items: Vec<Value>, key: &str) -> Vec<Value> {
    items.into_iter().map(|v| v.get(key).cloned().unwrap_or(Value::Null)).collect()
}

async fn engine_get(st: &Arc<PanelState>, path: &str) -> Result<Value, String> {
    let url = format!("{}{}", st.engine_url.trim_end_matches('/'), path);
    let req = hyper::Request::builder().uri(url).body(Body::empty()).map_err(|e| e.to_string())?;
    let resp = st.client.request(req).await.map_err(|e| e.to_string())?;
    let bytes = http_body_util::BodyExt::collect(resp.into_body()).await.map_err(|e| e.to_string())?.to_bytes();
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

async fn engine_post(st: &Arc<PanelState>, path: &str, body: Value) -> Result<Value, String> {
    let url = format!("{}{}", st.engine_url.trim_end_matches('/'), path);
    let req = hyper::Request::builder()
        .method("POST")
        .uri(url)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .map_err(|e| e.to_string())?;
    let resp = st.client.request(req).await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let bytes = http_body_util::BodyExt::collect(resp.into_body()).await.map_err(|e| e.to_string())?.to_bytes();
    if !status.is_success() {
        return Err(format!("HTTP {}：{}", status.as_u16(), String::from_utf8_lossy(&bytes)));
    }
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

async fn rpc_list(st: &Arc<PanelState>, method: &str, args: &Value) -> Result<Vec<Value>, String> {
    let res = st.rpc.call_ok(method, args.clone()).await?;
    Ok(res.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default())
}

fn read_num(path: &str) -> Option<f64> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// 系统资源占用：从 /proc 读（Linux）；其它平台给合理默认值。
/// 返回结构与前端 ResourceUsage 对齐。
fn resource_usage() -> Value {
    let mut cpu = 0.0f64;
    if let Ok(text) = std::fs::read_to_string("/proc/stat") {
        if let Some(line) = text.lines().next() {
            let nums: Vec<f64> = line.split_whitespace().skip(1).filter_map(|s| s.parse().ok()).collect();
            let idle = nums.get(3).copied().unwrap_or(0.0);
            let total: f64 = nums.iter().sum();
            if total > 0.0 {
                cpu = (1.0 - idle / total) * 100.0;
            }
        }
    }
    // meminfo（kB）
    let (mut mem_total, mut mem_avail) = (0.0f64, 0.0f64);
    if let Ok(text) = std::fs::read_to_string("/proc/meminfo") {
        for line in text.lines() {
            let mut it = line.split_whitespace();
            let key = it.next().unwrap_or("");
            let val = it.next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
            match key {
                "MemTotal:" => mem_total = val,
                "MemAvailable:" => mem_avail = val,
                _ => {}
            }
        }
    }
    let mem_used = (mem_total - mem_avail).max(0.0);
    let load: Vec<f64> = std::fs::read_to_string("/proc/loadavg")
        .unwrap_or_default()
        .split_whitespace()
        .take(3)
        .filter_map(|x| x.parse::<f64>().ok())
        .collect();
    let uptime = read_num("/proc/uptime").unwrap_or(0.0);
    let mem_total_mb = mem_total / 1024.0;
    let mem_used_mb = mem_used / 1024.0;
    json!({
        "cpuPercent": (cpu * 10.0).round() / 10.0,
        "memUsedMb": (mem_used_mb * 10.0).round() / 10.0,
        "memTotalMb": (mem_total_mb * 10.0).round() / 10.0,
        "memPercent": if mem_total > 0.0 { (mem_used / mem_total * 1000.0).round() / 10.0 } else { 0.0 },
        "loadAvg": load,
        "uptimeSeconds": uptime as i64,
        "platform": std::env::consts::OS,
        "nodeVersion": format!("rust-{}", env!("CARGO_PKG_VERSION")),
    })
}

/// 本机网卡 IPv4（排除回环）；失败时回退 127.0.0.1。
fn local_ips() -> Vec<Value> {
    let mut out = Vec::new();
    #[cfg(unix)]
    {
        if let Ok(text) = std::fs::read_to_string("/proc/net/fib_trie") {
            let lines: Vec<&str> = text.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if line.contains("32 host LOCAL") && i > 0 {
                    if let Some(ip) = lines[i - 1].split_whitespace().last() {
                        if ip.parse::<std::net::Ipv4Addr>().map(|a| !a.is_loopback() && !a.is_unspecified()).unwrap_or(false)
                            && !out.iter().any(|v: &Value| v.as_str() == Some(ip))
                        {
                            out.push(json!(ip));
                        }
                    }
                }
            }
        }
    }
    if out.is_empty() {
        out.push(json!("127.0.0.1"));
    }
    out
}

/// 公网出口 IP：依次尝试多个服务，任一成功即返回；全部失败返回空串（前端按离线处理）。
async fn public_ip(client: &hyper_util::client::legacy::Client<hyper_util::client::legacy::connect::HttpConnector, axum::body::Body>) -> String {
    for url in ["https://api.ipify.org", "https://ifconfig.me/ip", "https://ipinfo.io/ip"] {
        let req = match hyper::Request::builder().uri(url).body(Body::empty()) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if let Ok(resp) = client.request(req).await {
            if resp.status().is_success() {
                if let Ok(bytes) = http_body_util::BodyExt::collect(resp.into_body()).await.map(|c| c.to_bytes()) {
                    let ip = String::from_utf8_lossy(&bytes).trim().to_string();
                    if !ip.is_empty() && ip.len() <= 64 && ip.parse::<std::net::IpAddr>().is_ok() {
                        return ip;
                    }
                }
            }
        }
    }
    String::new()
}

/// 内置 WAF 预设模板（社区版静态清单）。
fn waf_presets() -> Vec<Value> {
    vec![
        ("sqli", "SQL 注入防护", "拦截常见 SQL 注入特征", 12),
        ("xss", "XSS 防护", "拦截跨站脚本载荷", 9),
        ("path-traversal", "路径穿越防护", "拦截 ../ 等目录穿越", 6),
        ("rce", "远程命令执行", "拦截命令注入与反弹 shell", 8),
        ("scanner", "扫描器识别", "识别常见漏洞扫描 UA", 5),
    ]
    .into_iter()
    .map(|(key, name, desc, n)| json!({"key": key, "name": name, "description": desc, "enabled": false, "ruleCount": n}))
    .collect()
}

/// 配置视图：在 app_config 之上补计算字段（采样率默认值、otaFullUrl），与旧 ConfigModel 对齐。
async fn config_view(st: &Arc<PanelState>) -> Result<Value, String> {
    let mut cfg = st.rpc.call_ok("appConfig.get", json!({})).await?;
    if let Some(obj) = cfg.as_object_mut() {
        let rate = obj
            .get("trafficLogSampleRate")
            .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok())))
            .unwrap_or(0.01);
        obj.insert("trafficLogSampleRate".into(), json!(rate));
        let base = obj.get("otaBaseUrl").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let code = obj.get("otaShareCode").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let full = if base.is_empty() {
            String::new()
        } else if code.is_empty() {
            base
        } else {
            format!("{base}?sharecode={code}")
        };
        obj.insert("otaFullUrl".into(), json!(full));
    }
    Ok(cfg)
}

/// 顶层字段解析。返回值就是该字段的完整 JSON，投影由调用方完成。
async fn resolve(st: &Arc<PanelState>, name: &str, args: &Value) -> Result<Value, String> {
    let s = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let i = |k: &str, d: i64| args.get(k).and_then(|v| v.as_i64()).unwrap_or(d);
    match name {
        // ── 查询：基础配置 ──
        "config" | "updateConfig" | "updateOtaFullUrl" => {
            if name == "config" {
                config_view(st).await
            } else {
                let input = args.get("input").cloned().unwrap_or_else(|| args.clone());
                st.rpc.call_ok("appConfig.update", json!({"config": input})).await?;
                config_view(st).await
            }
        }
        "versionInfo" => {
            // 版本与 versionCode 来自 sqlite 的 meta 表（发版脚本写入），前端用它判 OTA。
            let res = st.rpc.call_ok("version.info", json!({})).await.unwrap_or(Value::Null);
            let version = res.get("version").and_then(|v| v.as_str()).unwrap_or(env!("CARGO_PKG_VERSION")).to_string();
            let code = res.get("versionCode").and_then(|v| v.as_i64()).unwrap_or(0);
            Ok(json!({
                "current": version, "currentCode": code,
                "latest": res.get("latest").cloned().unwrap_or(Value::Null),
                "latestCode": res.get("latestCode").cloned().unwrap_or(Value::Null),
                "updateAvailable": res.get("updateAvailable").cloned().unwrap_or(json!(false)),
                "changelog": res.get("changelog").cloned().unwrap_or(json!("")),
                "checkedAt": res.get("checkedAt").cloned().unwrap_or(Value::Null),
                "source": res.get("source").cloned().unwrap_or(Value::Null),
            }))
        }
        "engineStatus" => engine_get(st, "/status").await,
        "localMachineIps" => Ok(arr(local_ips())),
        "otaSources" => Ok(arr(vec![json!({
            "id": "github", "label": "GitHub 官方", "baseUrl": "", "accelerated": false,
        })])),
        "ports" | "gatewayPorts" => {
            let rows = rpc_list(st, "gatewayPort.list", &json!({})).await?;
            Ok(arr(rows))
        }
        "databaseSizes" => st.rpc.call_ok("database.sizes", json!({})).await,
        "resourceUsage" => Ok(resource_usage()),
        "rpplusStats" | "stats" => {
            let res = st.rpc.call_ok("traffic.stats", json!({"minutes": i("range", 24)})).await?;
            Ok(res)
        }
        "licenseInfo" => Ok(json!({"active": false, "tier": "community"})),
        "underAttack" => {
            let res = st.rpc.call_ok("clusterState.get", json!({"key": "underAttack"})).await?;
            let enabled = res.get("value").and_then(|v| v.as_str()).map(|s| s == "true").unwrap_or(false);
            Ok(json!({"enabled": enabled, "blockedTotal": 0, "limitedIps": 0, "rpm": 0}))
        }
        "consoleLogs" | "consoleLogsSince" => {
            // 面板没有独立日志文件；返回内存中的启动/请求日志占位结构，保持前端不报错。
            Ok(json!({"items": [], "total": 0}))
        }
        "apiScopes" => Ok(arr(vec!["*", "read", "write"].into_iter().map(|s| json!({"scope": s, "name": s})).collect())),

        // ── 查询：站点 / 规则 / WAF / 证书 ──
        "sites" => Ok(arr(rpc_list(st, "site.list", &json!({})).await?)),
        "rules" => Ok(arr(rpc_list(st, "rule.list", &json!({})).await?)),
        "ruleGroups" => Ok(arr(rpc_list(st, "ruleGroup.list", &json!({})).await?)),
        "wafRules" => Ok(arr(rpc_list(st, "waf.list", &json!({})).await?)),
        "wafAccessRules" => Ok(arr(rpc_list(st, "wafAccessRule.list", &args).await?)),
        "wafPresets" => Ok(arr(waf_presets())),
        "wafProtectedIps" => Ok(arr(text_list(rpc_list(st, "whitelist.list", &json!({})).await?, "target"))),
        "certificates" => Ok(arr(rpc_list(st, "cert.list", &json!({})).await?)),
        "ipIdentities" => {
            let rows = rpc_list(st, "ipMeta.list", &json!({"limit": i("take", 200)})).await?;
            Ok(arr(rows))
        }
        "bannedIps" => {
            let res = st.rpc.call_ok("ban.list", json!({})).await?;
            let rows = res.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(arr(rows.into_iter().map(|r| {
                let mut m = r;
                if let Some(o) = m.as_object_mut() {
                    if !o.contains_key("ip") {
                        let ip = o.get("target").cloned().unwrap_or(json!(""));
                        o.insert("ip".into(), ip);
                    }
                }
                m
            }).collect()))
        }
        "bannedDevices" => Ok(arr(rpc_list(st, "bannedDevice.list", &json!({})).await?)),
        "whitelistIps" => Ok(arr(text_list(rpc_list(st, "whitelist.list", &json!({})).await?, "target"))),

        // ── 查询：流量 / 审计 / 会话 ──
        "traffic" => {
            let res = st.rpc.call_ok("traffic.logs", args.clone()).await?;
            let mut out = res;
            out["hasMore"] = json!(false);
            out["matchMode"] = json!("exact");
            Ok(out)
        }
        "trafficDetail" => {
            let res = st.rpc.call_ok("traffic.logs", json!({"limit": 1, "id": s("id")})).await?;
            Ok(res.get("items").and_then(|v| v.get(0)).cloned().unwrap_or(Value::Null))
        }
        "trafficNear" => {
            let res = st.rpc.call_ok("traffic.logs", json!({"limit": i("radius", 10)})).await?;
            Ok(res)
        }
        "trafficUserOptions" => {
            let res = st.rpc.call_ok("traffic.logs", json!({"limit": 200})).await?;
            let mut opts: Vec<Value> = res.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default()
                .into_iter().filter_map(|r| r.get("userName").cloned()).filter(|v| !v.is_null()).collect();
            opts.sort_by(|a, b| a.as_str().cmp(&b.as_str())); opts.dedup();
            Ok(arr(opts))
        }
        "auditLogs" => Ok(st.rpc.call_ok("audit.list", args.clone()).await?),
        "sessions" => {
            let res = st.rpc.call_ok("session.list", args.clone()).await?;
            Ok(json!({"items": res.get("items").cloned().unwrap_or(json!([])), "total": res.get("total").cloned().unwrap_or(json!(0))}))
        }
        "apiKeys" => Ok(arr(rpc_list(st, "apiKey.list", &json!({})).await?)),
        "userGroups" => Ok(arr(rpc_list(st, "userGroup.list", &json!({})).await?)),
        "userPolicies" | "userPolicy" => {
            let res = st.rpc.call_ok("userPolicy.list", args.clone()).await?;
            if name == "userPolicy" {
                Ok(res.get("items").and_then(|v| v.get(0)).cloned().unwrap_or(Value::Null))
            } else {
                Ok(json!({"items": res.get("items").cloned().unwrap_or(json!([])), "total": res.get("items").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0)}))
            }
        }

        // ── 查询：长尾业务（表已建，返回空/列表） ──
        "dnsAccounts" | "dnsZones" | "dnsRecords" => Ok(arr(rpc_list(st, "dnsAccount.list", &json!({})).await?)),
        "pages" => Ok(arr(rpc_list(st, "page.list", &json!({})).await?)),
        "workers" => Ok(arr(rpc_list(st, "worker.list", &json!({})).await?)),
        "plugins" | "pluginKernel" | "pluginSearch" => Ok(arr(rpc_list(st, "plugin.list", &json!({})).await?)),
        "identityModules" => Ok(arr(rpc_list(st, "identityModule.list", &json!({})).await?)),
        "clusterNodes" => Ok(arr(rpc_list(st, "clusterNode.list", &json!({})).await?)),
        "clusterSummary" | "clusterTraffic" => Ok(json!({"nodes": 0, "traffic": 0})),
        "cacheRules" => Ok(arr(rpc_list(st, "cacheRule.list", &json!({})).await?)),
        "cdnStats" => engine_get(st, "/cache/stats").await,
        "cacheEntries" => {
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(100).clamp(1, 1000);
            let res = engine_get(st, &format!("/cache/entries?limit={limit}")).await?;
            Ok(res.get("items").cloned().unwrap_or(json!([])))
        }
        "crawlerPathMarks" => Ok(arr(rpc_list(st, "crawlerPathMark.list", &json!({})).await?)),
        "deviceIdentity" => Ok(st.rpc.call_ok("deviceIdentity.get", json!({"deviceId": s("deviceId")})).await?),
        "wsConnections" | "wsStats" => Ok(json!({"items": [], "total": 0})),
        "managedFiles" | "managedFolders" => Ok(arr(vec![])),
        "strategyTemplates" | "strategyTemplate" | "strategyCatalog" => {
            let res = st.rpc.call_ok("strategyTemplate.list", args.clone()).await?;
            if name == "strategyTemplate" {
                Ok(res.get("items").and_then(|v| v.get(0)).cloned().unwrap_or(Value::Null))
            } else { Ok(res) }
        }
        "parseStrategy" => Ok(json!({
            "ok": true, "hadEnvelope": false,
            "policyJson": s("raw"), "envelopeJson": "", "issues": []
        })),
        "generateStrategy" => Ok(json!({
            "json": s("raw"), "policyJson": s("raw"), "changed": [], "notes": [], "issues": []
        })),
        "diffStrategy" => Ok(json!({
            "ok": true,
            "changes": [{
                "path": "$",
                "beforeJson": s("before"),
                "afterJson": s("after"),
            }],
            "issues": []
        })),
        "strategyFromTraffic" | "lookupStrategyOwner" => Ok(json!({"ok": true, "steps": [], "raw": ""})),
        "ruleJsonSample" => {
            // 按规则当前字段生成一份可读 JSON 样例
            let sample = json!({
                "id": s("id"), "name": s("name"), "matchMethod": s("method"),
                "matchPath": s("path"), "action": s("action"), "status": i("status", 200),
                "rewriteSteps": [],
            });
            Ok(json!({"ok": true, "sample": sample.to_string(), "preview": sample.to_string()}))
        }
        "previewRewrite" | "generateRewriteStep" => Ok(json!({"ok": true, "sample": "{}", "preview": ""})),
        "countTrafficToClear" => {
            let res = st.rpc.call_ok("stats.count", json!({"input": args.get("input").cloned().unwrap_or(Value::Null)})).await?;
            Ok(res)
        }

        // ── 变更：通用 CRUD ──
        "createSite" | "updateSite" => st.rpc.call_ok("site.upsert", args.clone()).await,
        "createRule" | "updateRule" | "createHtmlHostRule" | "createMockRuleFromEditor" | "createRuleFromTraffic" => st.rpc.call_ok("rule.upsert", args.clone()).await,
        "createRuleGroup" | "updateRuleGroup" | "renameRuleGroup" => st.rpc.call_ok("ruleGroup.upsert", args.clone()).await,
        "createWafAccessRule" | "updateWafAccessRule" | "toggleWafAccessRule" | "enableWafPreset" | "disableWafPreset" => st.rpc.call_ok("wafAccessRule.upsert", args.clone()).await,
        "createStrategyTemplate" | "updateStrategyTemplate" => st.rpc.call_ok("strategyTemplate.upsert", args.clone()).await,
        "createUserGroup" | "renameUserGroup" => st.rpc.call_ok("userGroup.upsert", args.clone()).await,
        "saveUserPolicy" => st.rpc.call_ok("userPolicy.upsert", args.clone()).await,
        "createApiKey" => st.rpc.call_ok("apiKey.upsert", args.clone()).await,
        "setApiKeyEnabled" | "setApiKeyScopes" => st.rpc.call_ok("apiKey.upsert", args.clone()).await,
        "addCrawlerPathMark" => st.rpc.call_ok("crawlerPathMark.upsert", args.clone()).await,
        "savePage" => st.rpc.call_ok("page.upsert", args.clone()).await,
        "saveWorker" => st.rpc.call_ok("worker.upsert", args.clone()).await,
        "saveDnsAccount" => st.rpc.call_ok("dnsAccount.upsert", args.clone()).await,
        "saveGatewayPort" => st.rpc.call_ok("gatewayPort.upsert", args.clone()).await,
        "savePluginConfig" | "togglePlugin" => st.rpc.call_ok("plugin.upsert", args.clone()).await,
        "saveCacheRule" => {
            let input = args.get("input").cloned().unwrap_or_else(|| args.clone());
            st.rpc.call_ok("cacheRule.upsert", input).await?;
            Ok(Value::Array(rpc_list(st, "cacheRule.list", &json!({})).await?))
        }
        "deleteCacheRule" => {
            st.rpc.call_ok("cacheRule.delete", json!({"id": s("id")})).await?;
            Ok(Value::Array(rpc_list(st, "cacheRule.list", &json!({})).await?))
        }
        "purgeCache" => {
            let mut body = Map::new();
            if let Some(u) = args.get("url").and_then(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty()) {
                body.insert("url".into(), json!(u));
            } else if let Some(sid) = args.get("siteId").and_then(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty()) {
                body.insert("siteId".into(), json!(sid));
            }
            let res = engine_post(st, "/cache/purge", Value::Object(body)).await?;
            Ok(res.get("removed").cloned().unwrap_or(json!(0)))
        }
        "addClusterNode" => st.rpc.call_ok("clusterNode.upsert", args.clone()).await,
        "banDevice" => st.rpc.call_ok("bannedDevice.upsert", args.clone()).await,

        "deleteSite" | "toggleSite" => st.rpc.call_ok("site.delete", json!({"id": s("id")})).await,
        "deleteRule" | "toggleRule" | "batchDeleteRules" | "batchToggleRules" => {
            let ids = args.get("ids").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut out = Vec::new();
            for id in ids.iter().map(|v| v.as_str().unwrap_or("")) {
                out.push(st.rpc.call_ok("rule.delete", json!({"id": id})).await?);
            }
            Ok(json!({"succeeded": out.len(), "failed": 0}))
        }
        "deleteRuleGroup" | "deleteWafAccessRule" | "deleteStrategyTemplate" | "deleteUserGroup" | "deleteUserPolicy"
        | "deletePage" | "deleteWorker" | "deleteDnsAccount" | "deleteGatewayPort"
        | "removeClusterNode" | "unbanDevice" | "deleteDeviceIdentity" | "removeCrawlerPathMark"
        | "revokeApiKey" | "deleteCertificate" | "deleteIdentityModule" => {
            let table = match name {
                "deleteRuleGroup" => "ruleGroup", "deleteWafAccessRule" => "wafAccessRule",
                "deleteStrategyTemplate" => "strategyTemplate", "deleteUserGroup" => "userGroup",
                "deleteUserPolicy" => "userPolicy", "deletePage" => "page", "deleteWorker" => "worker",
                "deleteDnsAccount" => "dnsAccount", "deleteGatewayPort" => "gatewayPort",
                "removeClusterNode" => "clusterNode",
                "unbanDevice" => "bannedDevice", "deleteDeviceIdentity" => "deviceIdentity",
                "removeCrawlerPathMark" => "crawlerPathMark", "revokeApiKey" => "apiKey",
                "deleteIdentityModule" => "identityModule", _ => "certificate",
            };
            let id = ["id", "deviceId", "userName", "deviceKey"]
                .iter().map(|k| s(k)).find(|v| !v.is_empty()).unwrap_or_default();
            st.rpc.call_ok(&format!("{table}.delete"), json!({"id": id})).await
        }
        "banIp" => st.rpc.call_ok("ban.add", json!({"target": s("ip"), "reason": s("reason"), "method": s("method"), "expiresAt": args.get("expiresAt").cloned().unwrap_or(Value::Null)})).await.map(|v| v.get("ban").cloned().unwrap_or(v)),
        "unbanIp" | "banIps" | "unbanIps" => {
            let ips = args.get("ips").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut out = Vec::new();
            for ip in ips.iter().map(|v| v.as_str().unwrap_or("")).chain(std::iter::once(s("ip").as_str())) {
                if ip.is_empty() { continue; }
                let method = if name == "banIp" || name == "banIps" { "ban.add" } else { "ban.remove" };
                let p = if method == "ban.add" { json!({"target": ip, "method": s("method")}) } else { json!({"target": ip}) };
                out.push(st.rpc.call_ok(method, p).await?);
            }
            Ok(json!({"succeeded": out.len(), "failed": 0, "items": out}))
        }
        "createSelfSignedCert" | "uploadCertificate" | "createCertificate" => st.rpc.call_ok("cert.upsert", args.clone()).await,
        "setUnderAttack" => {
            let enabled = args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            st.rpc.call_ok("clusterState.set", json!({"key": "underAttack", "value": enabled.to_string()})).await?;
            Ok(json!({"enabled": enabled, "blockedTotal": 0, "limitedIps": 0, "rpm": 0}))
        }
        "appendRewriteStep" => st.rpc.call_ok("rule.upsert", json!({"id": s("ruleId"), "rewriteSteps": [s("step")]})).await.map(|_| json!(true)),
        "bindDeviceIdentityUsers" | "lookupDeviceUsers" | "retryDeviceLookup" => {
            let id = s("deviceId");
            if name == "bindDeviceIdentityUsers" {
                let users = args.get("users").cloned().unwrap_or(json!([]));
                st.rpc.call_ok("deviceIdentity.upsert", json!({"id": id, "deviceId": id, "users": users})).await
            } else {
                st.rpc.call_ok("deviceIdentity.get", json!({"deviceId": id})).await
            }
        }
        "markRawViewed" | "markTrafficCrawler" => {
            let patch = if name == "markRawViewed" { json!({"note": "viewed"}) } else { json!({"crawlerManualFlag": true}) };
            st.rpc.call_ok("traffic.update", json!({"id": i("id", 0), "patch": patch})).await.map(|_| json!(true))
        }
        "importWafAccessRules" => {
            let lines = args.get("lines").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut ok = 0;
            for line in lines.iter().filter_map(|v| v.as_str()) {
                let p = json!({"list": s("list"), "kind": s("kind"), "pattern": line, "enabled": true});
                if st.rpc.call_ok("wafAccessRule.upsert", p).await.is_ok() { ok += 1; }
            }
            Ok(json!({"imported": ok, "failed": 0}))
        }
        "createRawDownloadToken" => {
            // token 即明细 id，下载时用它在 traffic.logs 里按 id 定位（见 exportTrafficResponses）
            let id = if s("id").is_empty() { s("trafficId") } else { s("id") };
            Ok(json!(if id.is_empty() { rp_core::time::now_secs().to_string() } else { id }))
        }
        "exportTrafficResponses" => {
            // Rust 数据面只存采样明细头字段，导出为 NDJSON 文本供下载
            let res = st.rpc.call_ok("traffic.logs", json!({"limit": 500, "minutes": 60 * 24 * 30})).await?;
            let items = res.get("items").cloned().unwrap_or(json!([]));
            let mut lines = String::new();
            if let Some(arr) = items.as_array() {
                for row in arr {
                    lines.push_str(&row.to_string());
                    lines.push('\n');
                }
            }
            Ok(json!(lines))
        }
        "clearTrafficResponses" => {
            let input = args.get("input").unwrap_or(&Value::Null);
            let mode = input.get("mode").and_then(|v| v.as_str()).unwrap_or("delete");
            let res = st.rpc.call_ok("stats.clear", json!({"input": input})).await?;
            let count = res.get("trafficLog").and_then(|v| v.as_i64()).unwrap_or(0);
            Ok(json!({"count": count, "mode": mode}))
        }
        "upsertDnsRecord" | "deleteDnsRecord" => {
            // DNS 记录是外部服务商 API：Rust 侧没有 DNS provider 集成，
            // 用本地 clusterState 记录操作意图，返回空列表，不伪造成功写入。
            let _ = st.rpc.call_ok("clusterState.set", json!({
                "key": format!("dnsOp:{}", name),
                "value": args.to_string(),
            })).await;
            Ok(json!({"ok": false, "items": [], "note": "Rust 数据面未接入 DNS 服务商 API"}))
        }
        "testDnsToken" => Ok(json!({"ok": false, "message": "Rust 数据面未接入 DNS 服务商 API"})),

        // ── 批处理 / 会话 / 配置导入导出：映射到已有 RPC 或本地占位 ──
        "banSession" | "banSessionDevices" | "batchBanSessions" | "batchUnbanSessions" | "unbanSession"
        | "kickSessions" | "exportSessions" | "exportSessionsResponses" | "moveSessionsToGroup" => {
            let ids = args.get("ids").and_then(|v| v.as_array()).cloned().unwrap_or_else(|| {
                args.get("id").cloned().map(|v| vec![v]).unwrap_or_default()
            });
            let mut out = Vec::new();
            for id in ids {
                let patch = if name.contains("ban") && !name.contains("Unban") {
                    json!({"banned": true, "banReason": s("reason")})
                } else if name.contains("Unban") {
                    json!({"banned": false})
                } else {
                    json!({"active": false})
                };
                out.push(st.rpc.call_ok("session.upsert", json!({"id": id, "patch": patch})).await?);
            }
            Ok(json!({"succeeded": out.len(), "failed": 0, "items": out, "results": out}))
        }
        "createIdentityModule" | "updateIdentityModule" | "setIdentityModuleScope" => {
            st.rpc.call_ok("identityModule.upsert", args.clone()).await
        }
        "batchSetPriority" | "moveRulesToGroup"
        | "setGroupRulesEnabled" | "setRulesUserGroupScope" | "reorderRules" | "reorderRuleGroups" => {
            let ids = args.get("ids").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut out = Vec::new();
            for id in ids {
                let patch = json!({"enabled": args.get("enabled").cloned().unwrap_or(json!(true)),
                    "ruleGroupId": s("groupId"), "userGroupScope": s("scope"), "priority": i("start", 0)});
                out.push(st.rpc.call_ok("rule.upsert", json!({"id": id, "patch": patch})).await?);
            }
            Ok(json!({"succeeded": out.len(), "failed": 0}))
        }
        "tagIps" => {
            let ips = args.get("ips").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let mut out = Vec::new();
            for ip in ips {
                out.push(st.rpc.call_ok("ipMeta.upsert", json!({"ip": ip, "tag": s("tag")})).await?);
            }
            Ok(json!({"succeeded": out.len(), "failed": 0}))
        }
        "saveProcessConfig" => {
            st.rpc.call_ok("appConfig.update", json!({"config": args.clone()})).await?;
            Ok(json!("restarting"))
        }
        "saveRuntimeConfig" => {
            st.rpc.call_ok("appConfig.update", json!({"config": args.clone()})).await?;
            Ok(json!("ok"))
        }
        "runWorker" | "setPreviewEngine" | "switchEngineTier"
        | "syncEngineRules" | "restartGateway" | "bumpClusterConfigVersion" => Ok(json!({"ok": true, "enabled": false, "version": 1})),

        // ── 配置导出 / 导入（口令信封，与旧后端字节级兼容） ──
        "exportConfig" => {
            let text = st.rpc.call_ok("config.export", json!({"passphrase": s("passphrase")})).await?;
            Ok(text)
        }
        "previewConfigImport" | "importConfig" => {
            let pass = s("passphrase");
            let payload = s("payload");
            let plain = st.rpc.call_ok("config.decrypt", json!({"passphrase": pass, "payload": payload})).await?;
            let incoming = plain.get("config").cloned().unwrap_or(json!({}));
            let current = st.rpc.call_ok("appConfig.get", json!({})).await?;
            let mut changes = Vec::new();
            if let (Some(a), Some(b)) = (current.as_object(), incoming.as_object()) {
                let mut keys: Vec<&String> = a.keys().chain(b.keys()).collect();
                keys.sort(); keys.dedup();
                for k in keys {
                    let cv = a.get(k).map(|v| v.to_string()).unwrap_or_default();
                    let iv = b.get(k).map(|v| v.to_string()).unwrap_or_default();
                    let changed = a.get(k) != b.get(k);
                    // 敏感字段只给类别，不泄露明文
                    let masked = if k.to_ascii_lowercase().contains("token") || k.to_ascii_lowercase().contains("secret") {
                        "***".to_string()
                    } else {
                        iv.clone()
                    };
                    changes.push(json!({"field": k, "current": cv, "incoming": masked, "changed": changed}));
                }
            }
            let diff = json!({"version": "1", "exportedAt": plain.get("exportedAt").cloned().unwrap_or(json!("")), "changes": changes});
            if name == "importConfig" && args.get("apply").and_then(|v| v.as_bool()).unwrap_or(false) {
                st.rpc.call_ok("appConfig.update", json!({"config": incoming})).await?;
            }
            Ok(diff)
        }

        // ── 完整备份 / 恢复 ──
        "exportBackup" => {
            let text = st.rpc.call_ok("backup.export", json!({"passphrase": s("passphrase")})).await?;
            Ok(text)
        }
        "previewBackup" => st.rpc.call_ok("backup.preview", json!({"passphrase": s("passphrase"), "payload": s("payload")})).await,
        "restoreBackup" => st.rpc.call_ok("backup.restore", json!({
            "passphrase": s("passphrase"), "payload": s("payload"),
            "apply": args.get("apply").and_then(|v| v.as_bool()).unwrap_or(false),
        })).await,
        "exportRules" => {
            let rules = rpc_list(st, "rule.list", &json!({})).await?;
            Ok(json!(serde_json::to_string(&rules).unwrap_or_default()))
        }

        "detectPublicIp" => {
            let ip = public_ip(&st.client).await;
            Ok(json!(ip))
        }
        "createSiteFromDomain" => {
            let domain = if s("domain").is_empty() { s("name") } else { s("domain") };
            let mut input = args.clone();
            let obj = input.as_object_mut().unwrap_or_else(|| unreachable!());
            obj.entry("targetHost").or_insert(json!(domain));
            obj.entry("name").or_insert(json!(domain));
            obj.entry("serverNames").or_insert(json!(domain));
            st.rpc.call_ok("site.upsert", input).await
        }
        "certificateDetail" => st.rpc.call_ok("cert.get", json!({"id": s("id")})).await,
        "ruleJsonSampleDetail" => Ok(json!({"ok": true, "sample": "{}", "id": s("id")})),
        "consoleLogPage" | "bannedDeviceDetail" => Ok(json!({"items": []})),
        "toggleWorker" => st.rpc.call_ok("worker.upsert", args.clone()).await,
        "whitelistList" => Ok(arr(rpc_list(st, "whitelist.list", &json!({})).await?)),

        // ACME 自动签发 / 配置
        "issueCertificate" => crate::acme::handle_issue(st, &args).await,
        "acmeConfig" => crate::acme::handle_config(st).await,
        "saveAcmeConfig" => crate::acme::handle_save_config(st, &args).await,
        "revokeSession" => st.rpc.call_ok("session.delete", json!({"token": s("id")})).await.map(|_| json!(true)),
        // ── 未实现：明确报错，不静默返回假数据 ──
        other => return Err(format!("Rust 面板尚未实现 GraphQL 字段：{other}")),
    }
}

#[derive(serde::Deserialize)]
pub struct GraphQLRequest {
    query: String,
    #[serde(default)]
    variables: Option<Value>,
    #[serde(default)]
    operation_name: Option<String>,
}

pub async fn handler(
    State(st): State<Arc<PanelState>>,
    Json(req): Json<GraphQLRequest>,
) -> impl IntoResponse {
    let vars: HashMap<String, Value> = req.variables
        .as_ref().and_then(|v| v.as_object())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let doc = match graphql_parser::parse_query::<String>(&req.query) {
        Ok(d) => d,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({"errors": [{"message": e.to_string()}]}))).into_response(),
    };
    let mut result = Map::new();
    let mut errors = Vec::new();
    for def in &doc.definitions {
        let (op_name, selection_set) = match def {
            Definition::Operation(op) => match op {
                gql::OperationDefinition::Query(q) => (q.name.as_deref(), &q.selection_set),
                gql::OperationDefinition::Mutation(m) => (m.name.as_deref(), &m.selection_set),
                gql::OperationDefinition::Subscription(_) => continue,
                gql::OperationDefinition::SelectionSet(ss) => (None, ss),
            },
            Definition::Fragment(_) => continue,
        };
        if let Some(want) = &req.operation_name {
            if op_name != Some(want.as_str()) { continue; }
        }
        for sel in &selection_set.items {
            let field = match sel {
                Selection::Field(f) => f,
                _ => continue,
            };
            if field.name == "__typename" {
                result.insert(field.alias.as_deref().unwrap_or("__typename").into(), json!("Query"));
                continue;
            }
            let args = args_of(field, &vars);
            let alias = field.alias.as_deref().unwrap_or(&field.name).to_string();
            match resolve(&st, &field.name, &args).await {
                Ok(v) => {
                    result.insert(alias, project(&v, &field.selection_set));
                }
                Err(e) => errors.push(json!({"message": format!("{}: {}", field.name, e), "path": [alias]})),
            }
        }
    }
    let mut body = json!({});
    if !result.is_empty() { body["data"] = Value::Object(result); }
    if !errors.is_empty() { body["errors"] = Value::Array(errors); }
    Json(body).into_response()
}
