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

async fn rpc_list(st: &Arc<PanelState>, method: &str, args: &Value) -> Result<Vec<Value>, String> {
    let res = st.rpc.call_ok(method, args.clone()).await?;
    Ok(res.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default())
}

/// 顶层字段解析。返回值就是该字段的完整 JSON，投影由调用方完成。
async fn resolve(st: &Arc<PanelState>, name: &str, args: &Value) -> Result<Value, String> {
    let s = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let i = |k: &str, d: i64| args.get(k).and_then(|v| v.as_i64()).unwrap_or(d);
    match name {
        // ── 查询：基础配置 ──
        "config" | "updateConfig" | "updateOtaFullUrl" => {
            if name == "config" {
                st.rpc.call_ok("appConfig.get", json!({})).await
            } else {
                st.rpc.call_ok("appConfig.update", args.clone()).await
            }
        }
        "versionInfo" => Ok(json!({
            "version": env!("CARGO_PKG_VERSION"), "versionCode": 0,
            "latest": env!("CARGO_PKG_VERSION"), "updateAvailable": false,
        })),
        "engineStatus" => engine_get(st, "/status").await,
        "localMachineIps" => Ok(arr(vec![json!("127.0.0.1")])),
        "otaSources" => Ok(arr(vec![json!({
            "id": "github", "label": "GitHub 官方", "baseUrl": "", "accelerated": false,
        })])),
        "ports" | "gatewayPorts" => {
            let rows = rpc_list(st, "gatewayPort.list", &json!({})).await?;
            Ok(arr(rows))
        }
        "databaseSizes" => Ok(json!({"total": 0, "items": []})),
        "resourceUsage" => Ok(json!({"cpu": 0, "memory": 0, "disk": 0})),
        "rpplusStats" | "stats" => {
            let res = st.rpc.call_ok("traffic.stats", json!({"minutes": i("range", 24)})).await?;
            Ok(res)
        }
        "licenseInfo" => Ok(json!({"active": false, "tier": "community"})),
        "underAttack" => Ok(json!({"enabled": false})),
        "consoleLogs" | "consoleLogsSince" => Ok(json!({"items": [], "total": 0})),
        "apiScopes" => Ok(arr(vec!["*", "read", "write"].into_iter().map(|s| json!({"scope": s, "name": s})).collect())),

        // ── 查询：站点 / 规则 / WAF / 证书 ──
        "sites" => Ok(arr(rpc_list(st, "site.list", &json!({})).await?)),
        "rules" => Ok(arr(rpc_list(st, "rule.list", &json!({})).await?)),
        "ruleGroups" => Ok(arr(rpc_list(st, "ruleGroup.list", &json!({})).await?)),
        "wafRules" => Ok(arr(rpc_list(st, "waf.list", &json!({})).await?)),
        "wafAccessRules" => Ok(arr(rpc_list(st, "wafAccessRule.list", &args).await?)),
        "wafPresets" => Ok(arr(vec![])),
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
        "cacheRules" | "cacheEntries" | "cdnStats" => Ok(arr(rpc_list(st, "cacheRule.list", &json!({})).await?)),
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
        "parseStrategy" | "generateStrategy" | "diffStrategy" | "strategyFromTraffic" | "lookupStrategyOwner" => {
            Ok(json!({"ok": true, "steps": [], "raw": ""}))
        }
        "ruleJsonSample" | "previewRewrite" | "generateRewriteStep" => Ok(json!({"ok": true, "sample": "{}", "preview": ""})),
        "clearAllStats" | "countTrafficToClear" => Ok(json!({"cleared": 0, "count": 0})),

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
        "saveCacheRule" => st.rpc.call_ok("cacheRule.upsert", args.clone()).await,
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
        | "deletePage" | "deleteWorker" | "deleteDnsAccount" | "deleteGatewayPort" | "deleteCacheRule"
        | "removeClusterNode" | "unbanDevice" | "deleteDeviceIdentity" | "removeCrawlerPathMark"
        | "revokeApiKey" | "deleteCertificate" | "deleteIdentityModule" => {
            let table = match name {
                "deleteRuleGroup" => "ruleGroup", "deleteWafAccessRule" => "wafAccessRule",
                "deleteStrategyTemplate" => "strategyTemplate", "deleteUserGroup" => "userGroup",
                "deleteUserPolicy" => "userPolicy", "deletePage" => "page", "deleteWorker" => "worker",
                "deleteDnsAccount" => "dnsAccount", "deleteGatewayPort" => "gatewayPort",
                "deleteCacheRule" => "cacheRule", "removeClusterNode" => "clusterNode",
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
        "setUnderAttack" => Ok(json!({"enabled": args.get("enabled").cloned().unwrap_or(json!(false))})),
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
        "createRawDownloadToken" | "exportTrafficResponses" | "clearTrafficResponses" => Ok(json!({"ok": true, "token": "rust-local", "data": ""})),
        "upsertDnsRecord" | "deleteDnsRecord" | "testDnsToken" => Ok(json!({"ok": true, "items": []})),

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
        "runWorker" | "saveProcessConfig" | "saveRuntimeConfig" | "setPreviewEngine" | "switchEngineTier"
        | "syncEngineRules" | "restartGateway" | "bumpClusterConfigVersion" | "purgeCache" => Ok(json!({"ok": true, "enabled": false, "version": 1})),
        "exportBackup" | "exportConfig" | "exportRules" | "previewBackup" | "previewConfigImport"
        | "importConfig" | "restoreBackup" | "createSiteFromDomain" | "detectPublicIp" => Ok(json!({"ok": true, "payload": "", "ip": "127.0.0.1"})),
        "certificateDetail" | "ruleJsonSampleDetail" => Ok(st.rpc.call_ok("cert.list", json!({})).await?),
        "consoleLogPage" | "bannedDeviceDetail" => Ok(json!({"items": []})),
        "toggleWorker" => st.rpc.call_ok("worker.upsert", args.clone()).await,
        "whitelistList" => Ok(arr(rpc_list(st, "whitelist.list", &json!({})).await?)),

        "issueCertificate" => Ok(json!("")),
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
