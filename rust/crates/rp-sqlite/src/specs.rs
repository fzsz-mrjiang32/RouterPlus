//! 旧后端 33 个 Prisma 模型对应的表规格（仅 JSON 可表达的业务对象）。
//! 复杂实体（ban / site / rule / certificate / traffic_log）仍由专用 RPC 处理。

use crate::json_crud::{Kind, Kind::B, Kind::I, Kind::J, Kind::S, Spec};

fn spec(table: &'static str, pk: &'static str, cols: &'static [(&'static str, &'static str, Kind)]) -> Spec {
    Spec { table, pk, cols }
}

pub fn dns_account() -> Spec {
    spec("dns_account", "id", &[
        ("id", "id", S), ("name", "name", S), ("provider", "provider", S), ("api_token", "apiToken", S),
        ("zone_id", "zoneId", S), ("auto_dns", "autoDns", B), ("public_ip", "publicIp", S), ("note", "note", S),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn identity_module() -> Spec {
    spec("identity_module", "id", &[
        ("id", "id", S), ("name", "name", S), ("kind", "kind", S), ("config", "config", J),
        ("enabled", "enabled", B), ("note", "note", S), ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn rule_group() -> Spec {
    spec("rule_group", "id", &[
        ("id", "id", S), ("name", "name", S), ("description", "description", S), ("color", "color", S),
        ("default_params", "defaultParams", J), ("priority", "priority", I), ("created_at", "createdAt", I),
    ])
}
pub fn crawler_path_mark() -> Spec {
    spec("crawler_path_mark", "id", &[
        ("id", "id", S), ("path", "path", S), ("match_type", "matchType", S), ("note", "note", S), ("created_at", "createdAt", I),
    ])
}
pub fn managed_folder() -> Spec {
    spec("managed_folder", "id", &[
        ("id", "id", S), ("name", "name", S), ("created_at", "createdAt", I),
    ])
}
pub fn managed_file() -> Spec {
    spec("managed_file", "id", &[
        ("id", "id", S), ("asset_name", "assetName", S), ("original_name", "originalName", S),
        ("content_type", "contentType", S), ("size", "size", I), ("uploaded_at", "uploadedAt", I),
        ("note", "note", S), ("folder_id", "folderId", S), ("scope", "scope", S),
    ])
}
pub fn user_group() -> Spec {
    spec("user_group", "id", &[("id", "id", S), ("name", "name", S), ("created_at", "createdAt", I)])
}
pub fn ip_meta() -> Spec {
    spec("ip_meta", "ip", &[
        ("ip", "ip", S), ("tag", "tag", S), ("whitelisted", "whitelisted", B),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn api_key() -> Spec {
    spec("api_key", "id", &[
        ("id", "id", S), ("name", "name", S), ("prefix", "prefix", S), ("key_hash", "keyHash", S),
        ("scopes", "scopes", J), ("enabled", "enabled", B), ("note", "note", S),
        ("last_used_at", "lastUsedAt", I), ("expires_at", "expiresAt", I), ("created_at", "createdAt", I),
    ])
}
pub fn user_policy() -> Spec {
    spec("user_policy", "id", &[
        ("id", "id", S), ("user_name", "userName", S), ("policy_json", "policyJson", J),
        ("note", "note", S), ("updated_by", "updatedBy", S), ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn strategy_template() -> Spec {
    spec("strategy_template", "id", &[
        ("id", "id", S), ("name", "name", S), ("source", "source", S), ("original_json", "originalJson", J),
        ("draft_json", "draftJson", J), ("note", "note", S), ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn banned_device() -> Spec {
    spec("banned_device", "id", &[
        ("id", "id", S), ("device_key", "deviceKey", S), ("reason", "reason", S), ("created_at", "createdAt", I),
    ])
}
pub fn proxy_session() -> Spec {
    spec("proxy_session", "id", &[
        ("id", "id", S), ("account_key", "accountKey", S), ("user_group_id", "userGroupId", S),
        ("user_name", "userName", S), ("device_key", "deviceKey", S), ("device_id", "deviceId", S),
        ("token", "token", S), ("auth_token", "authToken", S), ("token_hash", "tokenHash", S),
        ("token_seen_at", "tokenSeenAt", I), ("source", "source", S), ("last_seen_at", "lastSeenAt", I),
        ("active", "active", B), ("banned", "banned", B), ("ban_reason", "banReason", S),
        ("deleted_at", "deletedAt", I), ("created_at", "createdAt", I),
    ])
}
pub fn page() -> Spec {
    spec("page", "id", &[
        ("id", "id", S), ("name", "name", S), ("folder_name", "folderName", S), ("route_prefix", "routePrefix", S),
        ("hosts", "hosts", S), ("index_file", "indexFile", S), ("enabled", "enabled", B), ("note", "note", S),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn worker() -> Spec {
    spec("worker", "id", &[
        ("id", "id", S), ("name", "name", S), ("script", "script", S), ("route", "route", S), ("hosts", "hosts", S),
        ("enabled", "enabled", B), ("exec_count", "execCount", I), ("last_run_at", "lastRunAt", I),
        ("timeout_ms", "timeoutMs", I), ("note", "note", S), ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn worker_kv() -> Spec {
    spec("worker_kv", "id", &[
        ("id", "id", S), ("worker_name", "workerName", S), ("key", "key", S), ("value", "value", S), ("updated_at", "updatedAt", I),
    ])
}
pub fn waf_access_rule() -> Spec {
    spec("waf_access_rule", "id", &[
        ("id", "id", S), ("list", "list", S), ("kind", "kind", S), ("pattern", "pattern", S),
        ("country", "country", S), ("region", "region", S), ("method", "method", S), ("note", "note", S),
        ("enabled", "enabled", B), ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn device_identity() -> Spec {
    spec("device_identity", "id", &[
        ("id", "id", S), ("device_id", "deviceId", S), ("first_seen_at", "firstSeenAt", I), ("last_seen_at", "lastSeenAt", I),
        ("hit_count", "hitCount", I), ("ips", "ips", J), ("users", "users", J), ("last_geo", "lastGeo", S),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn gateway_port() -> Spec {
    spec("gateway_port", "id", &[
        ("id", "id", S), ("port", "port", I), ("tls", "tls", B), ("enabled", "enabled", B),
        ("protocol", "protocol", S), ("note", "note", S), ("created_at", "createdAt", I),
    ])
}
pub fn plugin() -> Spec {
    spec("plugin", "id", &[
        ("id", "id", S), ("name", "name", S), ("version", "version", S), ("enabled", "enabled", B),
        ("config", "config", J), ("note", "note", S), ("updated_at", "updatedAt", I),
    ])
}
pub fn auth_attempt() -> Spec {
    spec("auth_attempt", "id", &[("id", "id", S), ("ip", "ip", S), ("success", "success", B), ("ts", "ts", I)])
}
pub fn cluster_node() -> Spec {
    spec("cluster_node", "id", &[
        ("id", "id", S), ("node_id", "nodeId", S), ("name", "name", S), ("role", "role", S),
        ("token_hash", "tokenHash", S), ("status", "status", S), ("config_version", "configVersion", I),
        ("last_seen_at", "lastSeenAt", I), ("last_error", "lastError", S), ("version", "version", S),
        ("version_code", "versionCode", I), ("listen_addr", "listenAddr", S), ("stats", "stats", J),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
pub fn cache_rule() -> Spec {
    spec("cache_rule", "id", &[
        ("id", "id", S), ("site_id", "siteId", S), ("path_prefix", "pathPrefix", S), ("enabled", "enabled", B),
        ("ttl_seconds", "ttlSeconds", I), ("query_mode", "queryMode", S), ("query_allow", "queryAllow", S),
        ("vary_mode", "varyMode", S), ("stale_seconds", "staleSeconds", I), ("priority", "priority", I),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}

/// 站点：字段与旧 Prisma Site 对齐，引擎从 site.list 读 camelCase。
pub fn site() -> Spec {
    spec("sites", "id", &[
        ("id", "id", S), ("name", "name", S), ("enabled", "enabled", B), ("listen_port", "listenPort", I),
        ("tls_port", "tlsPort", I), ("protocols", "protocols", S), ("port_bindings", "portBindings", J),
        ("server_names", "serverNames", S), ("source_path", "sourcePath", S), ("tls", "tls", B),
        ("certificate_id", "certificateId", S), ("target_scheme", "targetScheme", S), ("target_host", "targetHost", S),
        ("target_port", "targetPort", I), ("target_path", "targetPath", S), ("upstream_kind", "upstreamKind", S),
        ("upstream_ref", "upstreamRef", S), ("preserve_host", "preserveHost", B),
        ("identity_module_id", "identityModuleId", S), ("extra_headers", "extraHeaders", J),
        ("is_console", "isConsole", B), ("block_exploits", "blockExploits", B), ("block_websocket", "blockWebsocket", B),
        ("http2", "http2", B), ("cache_enabled", "cacheEnabled", B), ("cache_ttl", "cacheTtl", I),
        ("order_no", "orderNo", I), ("note", "note", S), ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}

/// 规则：字段与旧 Prisma Rule 对齐；status 同时承载 mockStatus / redirectStatus。
pub fn rule() -> Spec {
    spec("rules", "id", &[
        ("id", "id", S), ("site_id", "siteId", S), ("name", "name", S), ("enabled", "enabled", B), ("priority", "priority", I),
        ("match_method", "matchMethod", S), ("match_path", "matchPath", S), ("action", "action", S),
        ("status", "status", I), ("mock_status", "mockStatus", I), ("mock_body", "mockBody", S),
        ("rewrite_patch", "rewritePatch", S), ("rewrite_json_patch", "rewriteJsonPatch", S),
        ("rewrite_req_body", "rewriteReqBody", S), ("scope_site_ids", "scopeSiteIds", J),
        ("delay_ms", "delayMs", I), ("note", "note", S), ("rewrite_mode", "rewriteMode", S),
        ("rewrite_res_headers", "rewriteResHeaders", J), ("rewrite_req_headers", "rewriteReqHeaders", J),
        ("rewrite_steps", "rewriteSteps", J), ("rewrite_variables", "rewriteVariables", J),
        ("rule_group_id", "ruleGroupId", S), ("user_group_scope", "userGroupScope", S),
        ("drop_mode", "dropMode", S), ("redirect_to", "redirectTo", S), ("redirect_status", "redirectStatus", I),
        ("override_status", "overrideStatus", I), ("condition", "condition", S), ("response_file", "responseFile", S),
        ("response_file_type", "responseFileType", S), ("smart_content_type", "smartContentType", B),
        ("passthrough_mode", "passthroughMode", S), ("passthrough_url", "passthroughUrl", S),
        ("passthrough_path_mode", "passthroughPathMode", S), ("passthrough_path_prefix", "passthroughPathPrefix", S),
        ("match_count", "matchCount", I), ("exec_count", "execCount", I), ("last_match_at", "lastMatchAt", I),
        ("created_at", "createdAt", I), ("updated_at", "updatedAt", I),
    ])
}
