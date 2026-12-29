use axum::Json;
use utoipa::openapi::security::{HttpAuthScheme, HttpBuilder, SecurityScheme};
use utoipa::{Modify, OpenApi};

use crate::admin::auth::ChangePasswordRequest;
use crate::admin::traffic::{IpSummary, ReplayResult};
use crate::models::*;

/// OpenAPI 文档：`GET /api/openapi.json`，也支持 `rp openapi` 离线导出给前端生成类型。
#[derive(OpenApi)]
#[openapi(
    info(
        title = "RouterPlus++ API",
        version = "0.1.0",
        description = "RouterPlus++ 单二进制后端：数据面代理 + 控制面 REST。除登录与健康检查外都需要会话令牌（Bearer 或 rp_session cookie）。"
    ),
    paths(
        crate::admin::auth::login,
        crate::admin::auth::logout,
        crate::admin::auth::me,
        crate::admin::auth::session,
        crate::admin::auth::change_password,
        crate::admin::auth::set_avatar,
        crate::admin::auth::clear_avatar,
        crate::admin::sites::list,
        crate::admin::sites::get_one,
        crate::admin::sites::create,
        crate::admin::sites::update,
        crate::admin::sites::delete,
        crate::admin::rules::list,
        crate::admin::rules::get_one,
        crate::admin::rules::create,
        crate::admin::rules::update,
        crate::admin::rules::delete,
        crate::admin::rules::reorder,
        crate::admin::bans::list,
        crate::admin::bans::create,
        crate::admin::bans::delete,
        crate::admin::bans::check,
        crate::admin::traffic::logs,
        crate::admin::traffic::ips,
        crate::admin::traffic::overview,
        crate::admin::traffic::series,
        crate::admin::traffic::detail,
        crate::admin::traffic::replay,
        crate::admin::ws::sessions,
        crate::admin::certs::list,
        crate::admin::certs::upload,
        crate::admin::certs::self_signed,
        crate::admin::certs::delete,
        crate::acme::start_issue,
        crate::acme::status,
        crate::acme::renewals,
        crate::admin::system::health,
        crate::admin::system::info,
        crate::admin::system::get_settings,
        crate::admin::system::put_settings,
        crate::admin::system::clear_cache,
        crate::admin::files::list,
        crate::admin::files::create_dir,
        crate::admin::files::upload,
        crate::admin::files::download,
        crate::admin::files::delete,
        crate::admin::pages::list,
        crate::admin::pages::get_one,
        crate::admin::pages::create,
        crate::admin::pages::update,
        crate::admin::pages::delete,
        crate::admin::pages::reload_geo,
        crate::admin::users::list,
        crate::admin::users::create,
        crate::admin::users::update,
        crate::admin::users::delete,
        crate::admin::apikeys::list,
        crate::admin::apikeys::create,
        crate::admin::apikeys::delete,
    ),
    components(schemas(
        Site, SiteInput, Rule, RuleInput, Ban, BanInput, BanCheck,
        Cert, CertUpload, CertSelfSigned, AcmeRenewal,
        crate::acme::AcmeInput, crate::acme::AcmeStatus,
        TrafficLog, Overview, ReplayResult, IpSummary,
        LoginRequest, LoginResponse, MeResponse, SystemInfo, ChangePasswordRequest,
        User, UserInput, UserUpdate, ApiKey, ApiKeyInput, ApiKeyCreated,
        crate::files::FileEntry, crate::admin::files::NewDir,
        Page, PageInput, crate::admin::auth::SessionProbe,
    )),
    modifiers(&SecurityAddon)
)]
pub struct ApiDoc;

struct SecurityAddon;

impl Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        if let Some(components) = openapi.components.as_mut() {
            components.add_security_scheme(
                "bearer",
                SecurityScheme::Http(HttpBuilder::new().scheme(HttpAuthScheme::Bearer).build()),
            );
        }
    }
}

pub async fn serve() -> Json<utoipa::openapi::OpenApi> {
    Json(ApiDoc::openapi())
}
