use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// 站点：把一组 Host 映射到上游。`server_names` 为空表示兜底站点。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub listen_port: Option<i64>,
    pub server_names: Vec<String>,
    pub upstream_scheme: String,
    pub upstream_host: String,
    pub upstream_port: i64,
    pub upstream_path: String,
    pub cache_enabled: bool,
    pub cache_ttl: i64,
    pub created_at: i64,
    pub updated_at: i64,
    /// 系统内置站点（控制台）：只读、不可删除，不对应 sites 表里的行。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub system: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SiteInput {
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub listen_port: Option<i64>,
    #[serde(default)]
    pub server_names: Vec<String>,
    #[serde(default = "default_scheme")]
    pub upstream_scheme: String,
    pub upstream_host: String,
    #[serde(default = "default_http_port")]
    pub upstream_port: i64,
    #[serde(default)]
    pub upstream_path: String,
    #[serde(default)]
    pub cache_enabled: bool,
    #[serde(default = "default_ttl")]
    pub cache_ttl: i64,
}

/// 规则：method + 路径前缀命中后执行动作。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: i64,
    pub site_id: Option<i64>,
    pub name: String,
    pub enabled: bool,
    pub priority: i64,
    pub match_method: String,
    pub match_path: String,
    pub action: String,
    pub target: String,
    pub status: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RuleInput {
    pub site_id: Option<i64>,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_priority")]
    pub priority: i64,
    #[serde(default = "default_any")]
    pub match_method: String,
    #[serde(default)]
    pub match_path: String,
    #[serde(default = "default_proxy")]
    pub action: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub status: i64,
}

/// WAF 规则：按 IP / 路径 / UA / 查询串匹配。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WafRule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub kind: String,
    pub pattern: String,
    pub action: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WafRuleInput {
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_kind")]
    pub kind: String,
    pub pattern: String,
    #[serde(default = "default_block")]
    pub action: String,
}

/// 封禁条目：`target` 是单个 IP 或 CIDR。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Ban {
    pub id: i64,
    pub target: String,
    pub reason: String,
    pub source: String,
    pub method: String,
    pub hits: i64,
    pub created_at: i64,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BanInput {
    pub target: String,
    #[serde(default)]
    pub reason: String,
    /// drop | status403
    #[serde(default = "default_ban_method")]
    pub method: String,
    /// 秒；0 或缺省 = 永久
    #[serde(default)]
    pub ttl_secs: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BanCheck {
    pub ip: String,
    pub banned: bool,
    pub ban: Option<Ban>,
}

/// TLS 证书（TLS 终止用）。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Cert {
    pub id: i64,
    pub domain: String,
    pub alt_names: Vec<String>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CertUpload {
    pub domain: String,
    #[serde(default)]
    pub alt_names: Vec<String>,
    pub cert_pem: String,
    pub key_pem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CertSelfSigned {
    pub domain: String,
    #[serde(default)]
    pub alt_names: Vec<String>,
    #[serde(default = "default_days")]
    pub days: i64,
}

/// 流量明细一条。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrafficLog {
    pub id: i64,
    pub ts: i64,
    pub ip: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub query: String,
    pub status: i64,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub duration_ms: i64,
    pub site_id: Option<i64>,
    pub blocked: bool,
    pub ua: String,
}

/// 概览统计（最近 N 分钟）。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub minutes: i64,
    pub requests: i64,
    pub blocked: i64,
    pub errors: i64,
    pub bytes_in: i64,
    pub bytes_out: i64,
    pub active_sites: i64,
    pub active_rules: i64,
    pub active_waf_rules: i64,
    pub active_bans: i64,
    pub cache_entries: i64,
    pub uptime_secs: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoginResponse {
    pub token: String,
    pub username: String,
    pub role: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MeResponse {
    pub username: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub version: String,
    pub version_code: i64,
    pub listen: String,
    pub tls_listen: String,
    pub admin_listen: String,
    pub data_dir: String,
    pub uptime_secs: i64,
}

fn default_true() -> bool {
    true
}
fn default_scheme() -> String {
    "http".into()
}
fn default_http_port() -> i64 {
    80
}
fn default_ttl() -> i64 {
    60
}
fn default_priority() -> i64 {
    100
}
fn default_any() -> String {
    "*".into()
}
fn default_proxy() -> String {
    "proxy".into()
}
fn default_block() -> String {
    "block".into()
}
fn default_kind() -> String {
    "path".into()
}
fn default_ban_method() -> String {
    "status403".into()
}
fn default_days() -> i64 {
    90
}

/// 控制台账号
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: i64,
    pub username: String,
    /// admin（可写）| viewer（只读）
    pub role: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserInput {
    pub username: String,
    pub password: String,
    #[serde(default = "default_viewer")]
    pub role: String,
}

fn default_viewer() -> String {
    "viewer".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserUpdate {
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
}

/// 外部系统用的长期密钥（库里只存哈希，明文只在创建时返回一次）
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: i64,
    pub name: String,
    /// 展示用前缀，例如 `npk_1a2b3c4d`
    pub prefix: String,
    pub scopes: Vec<String>,
    pub enabled: bool,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyInput {
    pub name: String,
    /// 例如 ["admin"] 或 ["read"]
    #[serde(default)]
    pub scopes: Vec<String>,
    /// 有效天数，缺省/0 = 永久
    #[serde(default)]
    pub expires_in_days: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyCreated {
    /// 完整密钥，只在这里返回一次
    pub key: String,
    pub meta: ApiKey,
}
