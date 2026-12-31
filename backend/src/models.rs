use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// 领域类型（Site / Rule / TrafficLog）由 schema/rp.model.yaml 生成，
// 唯一来源是 yaml；这里只做转发，不允许再手写一份（C2.1）。
pub use crate::models_gen::{Page, Rule, Site, TrafficDetail, TrafficLog};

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

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RuleInput {
    /// JSON 数组：[{kind:"ip|path|ua|query", value:"..."}]
    #[serde(default = "default_conditions")]
    pub conditions: String,
    /// 改写步骤链（ADR 0006）：[{target,op,name,value}]，只对 proxy 生效
    #[serde(default)]
    pub rewrite: String,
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

/// Page 绑定：一个域名 → 托管文件根下的一个目录。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageInput {
    /// 主机名（不含协议、端口、路径）
    pub domain: String,
    /// 相对 data/files 的目录；空 = 根目录
    #[serde(default)]
    pub dir: String,
    /// 找不到文件时是否回落到 `<dir>/index.html`
    #[serde(default)]
    pub spa: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// NULL = 全局（只评估全局规则）；绑定站点后按该站点的规则链评估
    #[serde(default)]
    pub site_id: Option<i64>,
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
    /// data URL；空字符串表示没有头像
    #[serde(default)]
    pub avatar: String,
    pub token: String,
    pub username: String,
    pub role: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MeResponse {
    pub username: String,
    pub role: String,
    /// data URL；空字符串表示没有头像
    #[serde(default)]
    pub avatar: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AvatarInput {
    /// data:image/(png|jpeg|webp|gif);base64,...
    pub data_url: String,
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

/// 站点就绪度检查的一条（T04）：`key` 是稳定的机器可读键（前端按它排版），
/// `status` 是 ok / warn / fail，`message` 是给人看的一句话。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessItem {
    /// host_unique | upstream_valid | cert_present | tls_listen | page_ready | enabled
    pub key: String,
    /// ok | warn | fail
    pub status: String,
    pub message: String,
}

/// 最近访问情况：只有数据支持才说「有请求」，0 请求不等于不通。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessSample {
    /// 最近一次请求的 Unix 秒；没有记录时为 null
    pub last_request_at: Option<i64>,
    /// 最近 24 小时的请求数
    pub requests_24h: i64,
    /// 最近 24 小时的 5xx 条数
    pub status_5xx: i64,
}

/// 站点就绪度：配置是否自洽 + 最近有没有请求（`GET /api/sites/{id}/readiness`）。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    pub items: Vec<ReadinessItem>,
    pub sample: ReadinessSample,
}

fn default_true() -> bool {
    true
}
fn default_conditions() -> String {
    "[]".into()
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
    /// data URL（空 = 用用户名首字母）
    #[serde(default)]
    pub avatar: String,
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

/// 进行中的 WebSocket 会话快照（只在内存里；断开后转成一条 traffic_logs）。
#[derive(Debug, Clone, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WsSessionInfo {
    pub id: i64,
    pub host: String,
    pub path: String,
    pub ip: String,
    pub ua: String,
    pub site_id: Option<i64>,
    /// Unix 秒
    pub started_at: i64,
    pub elapsed_ms: i64,
    pub bytes_in: i64,
    pub bytes_out: i64,
}
