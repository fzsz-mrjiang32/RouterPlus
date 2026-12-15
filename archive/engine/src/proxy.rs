//! 代理数据面。
//!
//! 热路径设计要点（都是压测后按数据改的，不是预设）：
//! - 规则集是不可变快照，`ArcSwap` 整体替换，读路径无锁；
//! - 请求上下文里的 host / 命中规则 id 用 `Arc<str>`，跨闭包共享只加引用计数；
//! - 请求头用 `mem::take` 移动而非克隆，hop-by-hop 判断直接读 `HeaderName`（本就小写）；
//! - 响应字节与延迟在**响应体流结束时**结算，而不是写完响应头就记；
//! - 统计走原子 + 分片，不抢同一把锁。

use crate::config::TierCapabilities;
use crate::module::Module;
use crate::rules::{CompiledRuleSet, MatchOutcome};
use crate::sites::{site_upstream_base, upstream_path_for, SiteRoute, SiteRouteSet};
use crate::stats::{Dimension, Direction, Outcome, Stats};
use crate::waf::{compile_waf, WafConfig, WafMethod, WafSnapshot, WafVerdict};
use arc_swap::ArcSwap;
use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Request, StatusCode, Uri};
use axum::response::Response;
use bytes::Bytes;
use http_body::{Frame, SizeHint};
use http_body_util::BodyExt;
use hyper_rustls::HttpsConnectorBuilder;
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Instant;

// 规则类型定义在 rules 模块；这里 re-export，保持既有调用点（ipc.rs / 集成测试）不变。
pub use crate::rules::{Rule, RuleAction};

/// 共享的 HTTP 客户端（连接池复用，tokio 多线程下并发安全）。
/// 用 rustls + webpki 根证书：同时支持 http/https 上游，容器内不依赖系统 CA 包。
pub type HttpForwardClient = Client<hyper_rustls::HttpsConnector<HttpConnector>, Body>;

pub fn build_client() -> HttpForwardClient {
    // v2.0.0-a5：根证书 = 系统 CA + webpki(Mozilla) 合并。
    // 旧实现只用 webpki-roots（纯 Mozilla 根），而默认上游 s.boeyu.com 是沃通(WoTrus)签发——
    // Mozilla 2016 年起已移除沃通信任，导致切换 engine 后 HTTPS 上游 TLS 验证全部失败，
    // 表现为「TLS 握手正常但响应全空」。合并系统 CA 后，部署机上受信任的沃通即可正常转发。
    let provider = rustls::crypto::ring::default_provider();
    let mut roots = rustls::RootCertStore::empty();
    // 1) 系统证书库（含部署环境的私根/沃通等）——部分读取失败不致命，继续用已加载的 + webpki
    let native = rustls_native_certs::load_native_certs();
    if !native.errors.is_empty() {
        tracing::warn!(errors = native.errors.len(), "读取系统根证书时有部分失败");
    }
    let mut added = 0usize;
    for cert in native.certs {
        if roots.add(cert).is_ok() {
            added += 1;
        }
    }
    tracing::info!(certs = added, "已加载系统根证书");
    // 2) webpki 自带 Mozilla 根兜底（容器/嵌入式无系统 CA 时仍可用）
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    // 逃生舱：ENGINE_INSECURE_TLS=1 时跳过证书校验（仅用于自签/测试上游，生产勿开）
    let insecure = std::env::var("ENGINE_INSECURE_TLS")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let tls_cfg = if insecure {
        tracing::warn!("ENGINE_INSECURE_TLS=1：已关闭上游证书校验（不安全，仅限测试）");
        rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .expect("ring provider 支持默认协议版本")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoCertVerify))
            .with_no_client_auth()
    } else {
        rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .expect("ring provider 支持默认协议版本")
            .with_root_certificates(roots)
            .with_no_client_auth()
    };

    let https = HttpsConnectorBuilder::new()
        .with_tls_config(tls_cfg)
        .https_or_http()
        .enable_http1()
        .build();
    Client::builder(TokioExecutor::new()).build(https)
}

/// 仅在 ENGINE_INSECURE_TLS=1 时装配：接受任意上游证书。
#[derive(Debug)]
struct NoCertVerify;
impl rustls::client::danger::ServerCertVerifier for NoCertVerify {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &rustls::pki_types::CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &rustls::pki_types::CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// 请求上下文：模块 on_request 钩子可读写。
#[derive(Debug, Clone)]
pub struct RequestContext {
    pub method: String,
    pub path: String,
    pub query: String,
    /// 用 Arc<str> 而非 String：下游统计/日志共享时只加引用计数
    pub host: Arc<str>,
    pub client_ip: String,
    /// 命中的规则 id（Arc 共享，热路径不复制字符串）
    pub matched_rules: Vec<Arc<str>>,
    /// 是否丢弃（blackhole，对应 TS 的 drop silent）
    pub drop: bool,
    /// 是否拒绝（403，对应 TS 的 status403）
    pub deny: bool,
    /// Mock 响应（status, body），对应 TS 的 mock 动作
    pub mock: Option<(u16, Arc<str>)>,
    /// Redirect 响应（status, location），对应 TS 的 redirect 动作
    pub redirect: Option<(u16, Arc<str>)>,
    /// 命中规则下标（优先级顺序），转发前用于应用改写链
    pub matched_idx: Vec<u32>,
    /// 是否有任何命中规则带请求头改写（无则跳过整条改写路径）
    pub has_rewrite: bool,
}

impl RequestContext {
    pub fn from_request(req: &Request<Body>) -> Self {
        let method = req.method().to_string();
        let uri: &Uri = req.uri();
        let path = uri.path().to_string();
        let query = uri.query().unwrap_or("").to_string();
        let host: Arc<str> = req
            .headers()
            .get("host")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .into();
        // v2.0.0-a7：client_ip 由 NestJS 入口用可信判定（trusted proxy）解析后，
        // 通过内部头 x-rpplus-client-ip 注入——入口侧会覆盖客户端同名头，杜绝伪造。
        // 数据面不信任客户端直传的 XFF，避免 WAF 被 X-Forwarded-For 绕过。
        let client_ip = req
            .headers()
            .get("x-rpplus-client-ip")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .to_string();
        Self {
            method,
            path,
            query,
            host,
            client_ip,
            matched_rules: Vec::new(),
            drop: false,
            deny: false,
            mock: None,
            redirect: None,
            matched_idx: Vec::new(),
            has_rewrite: false,
        }
    }
}

/// 共享的引擎运行状态（worker 间共享）。
#[derive(Clone)]
pub struct EngineState {
    pub stats: Stats,
    /// 规则快照：不可变，整体替换；读路径无锁。
    pub rules: Arc<ArcSwap<CompiledRuleSet>>,
    /// 站点路由快照：不可变，整体替换；读路径无锁（Balanced/Full 档位生效）。
    pub sites: Arc<ArcSwap<SiteRouteSet>>,
    /// WAF 快照：IP 封禁 / 白名单 / CIDR 访问控制（Balanced/Full 档位生效，整体替换）。
    pub waf: Arc<ArcSwap<WafSnapshot>>,
    /// 默认上游：控制面可热下发（整体替换，读路径无锁）。
    default_upstream: Arc<ArcSwap<String>>,
    /// 模块快照：注册完成后固定，热路径只读，不取锁。
    modules: Arc<[Arc<dyn Module>]>,
    /// v2.0.0-a3：档位能力开关（决定站点路由等能力是否在数据面真正生效）。
    capabilities: TierCapabilities,
    pub client: HttpForwardClient,
}

impl std::fmt::Debug for EngineState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EngineState")
            .field("stats", &self.stats)
            .field("default_upstream", &self.default_upstream())
            .field("sites", &self.sites.load().len())
            .field("capabilities", &self.capabilities)
            .field("modules", &self.modules.len())
            .finish_non_exhaustive()
    }
}

impl EngineState {
    pub fn new(default_upstream: String) -> Self {
        Self {
            stats: Stats::new(),
            // 不可变快照：控制面整体替换，读路径无锁（ArcSwap::load 只做一次原子读）
            rules: Arc::new(ArcSwap::from_pointee(CompiledRuleSet::default())),
            sites: Arc::new(ArcSwap::from_pointee(SiteRouteSet::default())),
            waf: Arc::new(ArcSwap::from_pointee(WafSnapshot::default())),
            default_upstream: Arc::new(ArcSwap::from_pointee(default_upstream)),
            modules: Arc::from(Vec::new()),
            // 默认 Lite：站点路由等进阶能力关闭，兼容旧调用点（测试/ipc 夹具）。
            // 生产由 main.rs 用 cfg.capabilities() 覆盖为真实档位能力。
            capabilities: TierCapabilities {
                site_routing: false,
                waf: false,
                rewrite: false,
                worker: false,
                traffic_log: false,
            },
            client: build_client(),
        }
    }

    /// 装配数据面模块（启动时一次，之后只读）。
    pub fn with_modules(mut self, modules: Vec<Arc<dyn Module>>) -> Self {
        self.modules = Arc::from(modules);
        self
    }

    /// 注入档位能力开关（main.rs 启动时调用一次）。
    pub fn with_capabilities(mut self, capabilities: TierCapabilities) -> Self {
        self.capabilities = capabilities;
        self
    }

    /// 当前档位能力（只读）。
    pub fn capabilities(&self) -> TierCapabilities {
        self.capabilities
    }

    /// 热更新站点路由：编译成新快照后原子替换。
    pub fn replace_sites(&self, routes: Vec<SiteRoute>) {
        self.sites.store(Arc::new(SiteRouteSet::compile(routes)));
    }

    /// 当前站点条数。
    pub fn site_count(&self) -> usize {
        self.sites.load().len()
    }

    /// 热更新 WAF 规则：编译成新快照后原子替换（Balanced/Full 档位在数据面执行）。
    pub fn replace_waf(&self, cfg: WafConfig) {
        self.waf.store(compile_waf(cfg));
    }

    /// 当前 WAF 条目数（供 IPC status 上报）。
    pub fn waf_count(&self) -> usize {
        let s = self.waf.load();
        if s.is_empty() { 0 } else { 1 }
    }

    pub fn module_count(&self) -> usize {
        self.modules.len()
    }

    /// 热更新规则：编译成新快照后原子替换（旧快照由最后一个读者释放）。
    pub fn replace_rules(&self, rules: Vec<Rule>) {
        self.rules.store(Arc::new(CompiledRuleSet::compile(rules)));
    }

    /// 控制面热更新默认上游地址。
    pub fn set_default_upstream(&self, upstream: String) {
        self.default_upstream.store(Arc::new(upstream));
    }

    /// 读取默认上游快照（无锁）。
    pub fn default_upstream(&self) -> String {
        self.default_upstream.load().as_ref().clone()
    }

    /// 当前规则条数。
    pub fn rule_count(&self) -> usize {
        self.rules.load().len()
    }
}

/// 响应体计量：按**实际流经**的字节累加，并在流结束/中断时结算延迟。
///
/// 早期实现用 `Content-Length` 估算字节、在 `handle_request` 返回时记延迟，
/// 两个口径都不对：chunked 响应字节数恒为 0；延迟只等于 TTFB，不含下载耗时。
struct AccountingBody {
    inner: hyper::body::Incoming,
    stats: Stats,
    /// 命中规则（Arc 克隆，零字符串复制）
    rules: Vec<Arc<str>>,
    host: Arc<str>,
    started: Instant,
    bytes: u64,
    settled: bool,
}

impl AccountingBody {
    fn settle(&mut self, error: bool) {
        if self.settled {
            return;
        }
        self.settled = true;
        self.stats.add_bytes(Direction::Out, self.bytes);
        self.stats
            .record_latency_us(self.started.elapsed().as_micros() as u64);
        for r in &self.rules {
            self.stats
                .record_dim(Dimension::Rule, r, self.bytes, error);
        }
        if !self.host.is_empty() {
            self.stats
                .record_dim(Dimension::Host, &self.host, self.bytes, error);
        }
    }
}

impl http_body::Body for AccountingBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if let Some(d) = frame.data_ref() {
                    this.bytes += d.len() as u64;
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(Some(Err(e))) => {
                this.settle(true);
                Poll::Ready(Some(Err(e)))
            }
            Poll::Ready(None) => {
                this.settle(false);
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

impl Drop for AccountingBody {
    fn drop(&mut self) {
        // 客户端提前断开 / 响应被丢弃：也要结算，否则这部分请求不进统计
        self.settle(false);
    }
}

/// 非转发分支（drop / deny / mock）的耗时结算。
struct LatencyGuard<'a> {
    started: Instant,
    stats: &'a Stats,
}
impl Drop for LatencyGuard<'_> {
    fn drop(&mut self) {
        self.stats
            .record_latency_us(self.started.elapsed().as_micros() as u64);
    }
}

/// 应用响应侧头改写（响应头配置 + `dir=res` 步骤）到已收集的上游响应头集合。
///
/// 抽成函数是因为响应体改写分支（缓冲）与流式分支都要走这一步，避免两处逻辑漂移。
/// 保护头按响应方向判定；set-cookie 允许多值，改写链只处理单值映射，这里补回原值。
fn rewrite_response_headers(
    out_headers: &mut HeaderMap,
    ctx: &RequestContext,
    state: &EngineState,
) {
    if !(ctx.has_rewrite && state.capabilities.rewrite) {
        return;
    }
    let mut plain = crate::rewrite::HeaderMap::new();
    for (k, v) in out_headers.iter() {
        if let Ok(s) = v.to_str() {
            plain.insert(k.as_str().to_ascii_lowercase(), s.to_string());
        }
    }
    let vars = std::collections::BTreeMap::new();
    let req_plain = crate::rewrite::HeaderMap::new();
    let tpl_ctx = crate::template::TemplateCtx {
        client_ip: &ctx.client_ip,
        method: &ctx.method,
        path: ctx.path.trim_start_matches('/'),
        host: &ctx.host,
        query: &ctx.query,
        req_headers: &req_plain,
        vars: &vars,
        user: None,
    };
    let snapshot = state.rules.load();
    if let Some(next) = snapshot.apply_response_rewrites(&ctx.matched_idx, &plain, &tpl_ctx) {
        let cookies: Vec<_> = out_headers
            .get_all(axum::http::header::SET_COOKIE)
            .iter()
            .cloned()
            .collect();
        apply_rewritten_headers(out_headers, &next, crate::rewrite::Direction::Res);
        for c in cookies {
            out_headers.append(axum::http::header::SET_COOKIE, c);
        }
    }
}

/// 缓冲响应体改写后，按实际发出的字节结算统计（流式分支由 AccountingBody 完成）。
fn settle_buffered_response(state: &EngineState, ctx: &RequestContext, started: Instant, bytes: u64) {
    state.stats.add_bytes(Direction::Out, bytes);
    state
        .stats
        .record_latency_us(started.elapsed().as_micros() as u64);
    for r in &ctx.matched_rules {
        state.stats.record_dim(Dimension::Rule, r, bytes, false);
    }
    if !ctx.host.is_empty() {
        state.stats.record_dim(Dimension::Host, &ctx.host, bytes, false);
    }
}

pub async fn handle_request(
    state: Arc<EngineState>,
    req: Request<Body>,
) -> Result<Response, StatusCode> {
    let started = Instant::now();
    state.stats.inc_requests();
    let mut ctx = RequestContext::from_request(&req);
    // 请求体字节：Content-Length 只能作为下界（chunked 请求为 0），
    // 精确值需要包一层计量体，代价是每个请求多一次 poll 包装，暂不做（入站方向通常很小）。
    let req_bytes = content_len(req.headers());
    state.stats.add_bytes(Direction::In, req_bytes);

    // v2.0.0-a7：WAF 访问控制（Balanced/Full 档位）。对齐 NestJS 执行顺序：
    // WAF 早于规则匹配、早于 IP 封禁。判定失败（无 IP / 规则异常）一律放行 fail-open。
    // Lite 档位不执行——数据面 WAF 能力由档位开关控制，与 engine-tiers.ts 口径一致。
    if state.capabilities.waf {
        let verdict = state.waf.load().evaluate(if ctx.client_ip.is_empty() {
            None
        } else {
            Some(&ctx.client_ip)
        });
        match verdict {
            WafVerdict::Block(method) => {
                let _latency = LatencyGuard {
                    started,
                    stats: &state.stats,
                };
                state.stats.outcome(Outcome::Blocked);
                record_dims(&state.stats, &ctx, 0, false);
                return Ok(match method {
                    WafMethod::Status403 => Response::builder()
                        .status(StatusCode::FORBIDDEN)
                        .header("content-type", "text/plain; charset=utf-8")
                        .body(Body::from("Forbidden: blocked by WAF access control"))
                        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
                    // drop = 黑洞，444 no-response 占位（与规则 drop 同源）
                    WafMethod::Drop => Response::builder()
                        .status(StatusCode::from_u16(444).unwrap_or(StatusCode::IM_A_TEAPOT))
                        .body(Body::empty())
                        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
                });
            }
            // Allow（白名单命中）与 None 都继续后续规则/转发，不提前返回。
            WafVerdict::Allow | WafVerdict::None => {}
        }
    }

    // 规则匹配：加载快照（一次原子读，无锁）→ 索引匹配 → 写回上下文。
    {
        let snapshot = state.rules.load();
        let mut outcome = MatchOutcome::default();
        snapshot.evaluate(&ctx.method, &ctx.path, &mut outcome);
        ctx.matched_rules = outcome.matched;
        ctx.drop = outcome.drop;
        ctx.deny = outcome.deny;
        ctx.mock = outcome.mock;
        ctx.redirect = outcome.redirect;
        ctx.matched_idx = outcome.matched_idx;
        // 响应侧改写也算「有改写」：否则只有 rewriteResHeaders 的规则会被整段跳过
        ctx.has_rewrite = snapshot.has_rewrite_for(&ctx.matched_idx)
            || snapshot.has_response_rewrite_for(&ctx.matched_idx);
    }

    // 模块钩子：让独立模块（如 boeyu）在规则之后、转发之前介入。
    for m in state.modules.iter() {
        m.on_request(&mut ctx);
    }

    if ctx.drop {
        let _latency = LatencyGuard {
            started,
            stats: &state.stats,
        };
        state.stats.outcome(Outcome::Dropped);
        record_dims(&state.stats, &ctx, 0, false);
        // 第6条对齐：drop = 真正不响应。用 444（NGINX no-response 约定）占位。
        return Ok(Response::builder()
            .status(StatusCode::from_u16(444).unwrap_or(StatusCode::IM_A_TEAPOT))
            .body(Body::empty())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
    }
    // v2.0.0-a6：redirect 动作（对齐 NestJS proxy.middleware.ts 的 302 跳转）。
    // 优先级 drop > redirect > deny > mock：drop 已在上面早退，这里先于 deny/mock。
    if let Some((status, location)) = ctx.redirect.clone() {
        let _latency = LatencyGuard {
            started,
            stats: &state.stats,
        };
        state.stats.outcome(Outcome::Redirected);
        record_dims(&state.stats, &ctx, 0, false);
        // 模板变量解析（白名单根，与 TS resolveTemplate 对齐），再校验目标合法性。
        let rendered = resolve_redirect_template(&location, &ctx);
        match sanitize_redirect_target(&rendered) {
            Some(target) => {
                return Ok(Response::builder()
                    .status(StatusCode::from_u16(status).unwrap_or(StatusCode::FOUND))
                    .header("location", target.as_ref())
                    .body(Body::empty())
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
            }
            None => {
                // 非法目标对齐 TS：降级 502（redirect_invalid），绝不放行到上游。
                tracing::warn!("redirect 目标非法，降级 502: {}", rendered);
                return Ok(Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .header("content-type", "application/json; charset=utf-8")
                    .body(Body::from(
                        "{\"status\":502,\"msg\":\"redirect_invalid\",\"data\":null}",
                    ))
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
            }
        }
    }
    if ctx.deny {
        let _latency = LatencyGuard {
            started,
            stats: &state.stats,
        };
        state.stats.outcome(Outcome::Blocked);
        record_dims(&state.stats, &ctx, 0, false);
        return Ok(Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("content-type", "text/plain; charset=utf-8")
            .body(Body::from("Forbidden: denied by engine rule"))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
    }
    if let Some((status, body)) = ctx.mock.clone() {
        let _latency = LatencyGuard {
            started,
            stats: &state.stats,
        };
        state.stats.outcome(Outcome::Mocked);
        let bytes = body.len() as u64;
        state.stats.add_bytes(Direction::Out, bytes);
        record_dims(&state.stats, &ctx, bytes, false);
        return Response::builder()
            .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
            .body(Body::from(body.to_string()))
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }

    // 真实转发到上游（连接池复用）。保留方法/路径/查询/请求头，去掉 hop-by-hop 头。
    // 请求头整体移动而非克隆：省掉每请求 N 次 HeaderName/Value 复制。
    let mut req = req;
    let in_headers: HeaderMap = std::mem::take(req.headers_mut());
    let mut body = req.into_body();
    // v2.0.0-a8 请求体整体替换（rewriteReqBody）：命中规则中最后一条有值的生效。
    // 只替换 body 并重算 content-length，其余语义（方法/查询/头）保持不变。
    let mut body_override_len: Option<usize> = None;
    // v2.0.0-a9 响应体 jsonPath 改写：命中规则含 jsonPath 步骤时，需要拿到解压后的
    // JSON 原文，因此强制上游返回 identity（否则 gzip/br 体无法解析）。
    let mut need_body_rewrite = false;
    if state.capabilities.rewrite {
        let snapshot = state.rules.load();
        if let Some(text) = snapshot.request_body_override(&ctx.matched_idx) {
            body_override_len = Some(text.len());
            body = Body::from(text.to_string());
        }
        need_body_rewrite = snapshot.has_body_rewrite_for(&ctx.matched_idx);
    }
    // v2.0.0-a3 站点路由：档位开启 site_routing 且快照命中站点时，按站点上游 + 重写路径转发；
    // 否则回落默认上游（Lite 档位 / 无匹配站点，行为与旧版完全一致）。
    let (upstream_base, effective_path) = if state.capabilities.site_routing {
        match state.sites.load().resolve(&ctx.host, &ctx.path) {
            Some(site) => (
                site_upstream_base(site),
                upstream_path_for(site, &ctx.path),
            ),
            None => (state.default_upstream(), ctx.path.clone()),
        }
    } else {
        (state.default_upstream(), ctx.path.clone())
    };
    let upstream = join_url(&upstream_base, &effective_path, &ctx.query);
    let upstream_uri: Uri = upstream.parse().map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut out_req = Request::builder()
        .method(ctx.method.as_str())
        .uri(upstream_uri)
        .body(body)
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    {
        let out_headers = out_req.headers_mut();
        out_headers.reserve(in_headers.len());
        for (k, v) in in_headers {
            match k {
                Some(k) if !is_hop_by_hop(k.as_str()) => {
                    out_headers.insert(k, v);
                }
                _ => {}
            }
        }

        // v2.0.0-a7 请求头改写 + 改写步骤：命中规则按优先级顺序依次应用（对齐 TS 请求期口径）。
        // 只在确有改写配置时才构建 map，未配置改写的档位零额外开销。
        if ctx.has_rewrite {
            let mut plain = crate::rewrite::HeaderMap::new();
            for (k, v) in out_headers.iter() {
                if let Ok(s) = v.to_str() {
                    plain.insert(k.as_str().to_ascii_lowercase(), s.to_string());
                }
            }
            let vars = std::collections::BTreeMap::new();
            let tpl_ctx = crate::template::TemplateCtx {
                client_ip: &ctx.client_ip,
                method: &ctx.method,
                path: ctx.path.trim_start_matches('/'),
                host: &ctx.host,
                query: &ctx.query,
                req_headers: &plain,
                vars: &vars,
                user: None,
            };
            let snapshot = state.rules.load();
            if let Some(next) = snapshot.apply_rewrites(&ctx.matched_idx, &plain, &tpl_ctx) {
                apply_rewritten_headers(out_headers, &next, crate::rewrite::Direction::Req);
            }
        }

        // 请求体被替换后必须重算 content-length，否则上游按旧长度截断/挂起。
        // 与 TS 一致：GET / HEAD 不写 content-length（本来就没有请求体）。
        if let Some(len) = body_override_len {
            if ctx.method != "GET" && ctx.method != "HEAD" {
                if let Ok(v) = axum::http::HeaderValue::from_str(&len.to_string()) {
                    out_headers.insert(axum::http::header::CONTENT_LENGTH, v);
                }
            }
        }

        // 响应体改写需要 JSON 原文：覆盖客户端的 accept-encoding，
        // 强制上游不压缩（对齐 TS `mustReadBody` 分支）。
        if need_body_rewrite {
            if let Ok(v) = axum::http::HeaderValue::from_str("identity") {
                out_headers.insert(axum::http::header::ACCEPT_ENCODING, v);
            }
        }
    }

    match state.client.request(out_req).await {
        Ok(up_resp) => {
            let (parts, up_body) = up_resp.into_parts();
            let ok = parts.status.is_success();
            state.stats.outcome(if ok {
                Outcome::Forwarded
            } else {
                Outcome::Error
            });

            // 收集上游响应头（过滤 hop-by-hop，由本端重新协商分块/长度）
            let mut headers = HeaderMap::new();
            headers.reserve(parts.headers.len());
            for (k, v) in parts.headers {
                if let Some(k) = k {
                    if !is_hop_by_hop(k.as_str()) {
                        headers.insert(k, v);
                    }
                }
            }

            if need_body_rewrite {
                // ---- 缓冲改写分支：需要 JSON 原文，无法流式 ----
                // 请求侧已强制 accept-encoding: identity，这里拿到的是未压缩体。
                let collected = up_body.collect().await;
                let bytes = match collected {
                    Ok(c) => c.to_bytes().to_vec(),
                    Err(e) => {
                        tracing::warn!("缓冲上游响应体失败: {e}");
                        state.stats.outcome(Outcome::Error);
                        record_dims(&state.stats, &ctx, 0, true);
                        return Err(StatusCode::BAD_GATEWAY);
                    }
                };
                let sent = bytes.len() as u64;

                // jsonPath 步骤改写（按命中顺序，字符串值走模板解析）
                let mut out_bytes = bytes;
                if state.capabilities.rewrite {
                    let vars = std::collections::BTreeMap::new();
                    let req_plain = crate::rewrite::HeaderMap::new();
                    let tpl_ctx = crate::template::TemplateCtx {
                        client_ip: &ctx.client_ip,
                        method: &ctx.method,
                        path: ctx.path.trim_start_matches('/'),
                        host: &ctx.host,
                        query: &ctx.query,
                        req_headers: &req_plain,
                        vars: &vars,
                        user: None,
                    };
                    let snapshot = state.rules.load();
                    if let Some(rewritten) =
                        snapshot.apply_body_rewrites(&ctx.matched_idx, &out_bytes, &tpl_ctx)
                    {
                        out_bytes = rewritten;
                    }
                }

                // 响应头改写（与流式分支共用同一套逻辑）
                rewrite_response_headers(&mut headers, &ctx, &state);

                // 重算 content-length（改写后长度可能变化）；identity 下无 content-encoding。
                if let Ok(v) = axum::http::HeaderValue::from_str(&out_bytes.len().to_string()) {
                    headers.insert(axum::http::header::CONTENT_LENGTH, v);
                }
                // 删除 transfer-encoding：本端已拿到完整 body，按固定长度回写。
                headers.remove(axum::http::header::TRANSFER_ENCODING);

                settle_buffered_response(&state, &ctx, started, sent);

                let mut resp = Response::new(Body::from(out_bytes));
                *resp.status_mut() = parts.status;
                *resp.headers_mut() = headers;
                Ok(resp)
            } else {
                // ---- 流式分支（既有路径，零缓冲、零额外分配） ----
                let accounted = AccountingBody {
                    inner: up_body,
                    stats: state.stats.clone(),
                    rules: ctx.matched_rules.clone(),
                    host: ctx.host.clone(),
                    started,
                    bytes: 0,
                    settled: false,
                };
                let mut resp = Response::new(Body::new(accounted));
                *resp.status_mut() = parts.status;
                let out_headers = resp.headers_mut();
                *out_headers = headers;

                // v2.0.0-a8 响应头改写 + `dir=res` 步骤
                rewrite_response_headers(out_headers, &ctx, &state);
                Ok(resp)
            }
        }
        Err(e) => {
            let _latency = LatencyGuard {
                started,
                stats: &state.stats,
            };
            tracing::warn!("转发到上游失败: {e}");
            state.stats.outcome(Outcome::Error);
            record_dims(&state.stats, &ctx, 0, true);
            Err(StatusCode::BAD_GATEWAY)
        }
    }
}

/// 非流式分支的维度统计（转发分支由 AccountingBody 在流结束时记录）。
fn record_dims(stats: &Stats, ctx: &RequestContext, out_bytes: u64, is_err: bool) {
    for r in &ctx.matched_rules {
        stats.record_dim(Dimension::Rule, r, out_bytes, is_err);
    }
    if !ctx.host.is_empty() {
        stats.record_dim(Dimension::Host, &ctx.host, out_bytes, is_err);
    }
}

/// 单次拼接上游 URL（一次分配，按需预留容量）。
fn join_url(base: &str, path: &str, query: &str) -> String {
    let base = base.trim_end_matches('/');
    let slash = usize::from(!path.starts_with('/'));
    let mut url = String::with_capacity(base.len() + path.len() + query.len() + 2 + slash);
    url.push_str(base);
    if slash == 1 {
        url.push('/');
    }
    url.push_str(path);
    if !query.is_empty() {
        url.push('?');
        url.push_str(query);
    }
    url
}

/// 模板变量白名单解析（对齐 TS `resolveTemplate` / `resolveVar`）。
/// 支持根：clientIp / method / path / query / query.<name> / host / req.header.<name>。
/// 未知变量、原型链关键字一律替换为空串；最多替换 64 次，防无限展开。
fn resolve_redirect_template(tpl: &str, ctx: &RequestContext) -> String {
    const MAX_REPLACEMENTS: usize = 64;
    const MAX_VALUE_CHARS: usize = 8 * 1024;
    let mut out = String::with_capacity(tpl.len());
    let bytes = tpl.as_bytes();
    let mut cursor = 0usize;
    let mut count = 0usize;
    while cursor < bytes.len() && count < MAX_REPLACEMENTS {
        // 找下一个 "{{"
        let rel_start = tpl[cursor..].find("{{");
        let Some(rel) = rel_start else {
            out.push_str(&tpl[cursor..]);
            cursor = bytes.len();
            break;
        };
        let start = cursor + rel;
        out.push_str(&tpl[cursor..start]);
        let after = &tpl[start + 2..];
        let Some(rel_end) = after.find("}}") else {
            // 没有闭合：剩余原样保留
            out.push_str("{{");
            out.push_str(after);
            cursor = bytes.len();
            break;
        };
        let raw_name = after[..rel_end].trim();
        let value = resolve_var(raw_name, ctx);
        let value = if value.chars().count() > MAX_VALUE_CHARS {
            value.chars().take(MAX_VALUE_CHARS).collect::<String>()
        } else {
            value
        };
        out.push_str(&value);
        cursor = start + 2 + rel_end + 2;
        count += 1;
    }
    if count >= MAX_REPLACEMENTS && cursor < bytes.len() {
        out.push_str(&tpl[cursor..]);
    }
    out
}

/// 解析单个变量名，与 TS `resolveVar` 白名单对齐。
fn resolve_var(name: &str, ctx: &RequestContext) -> String {
    if name.is_empty() {
        return String::new();
    }
    // 原型链关键字防护（与 TS FORBIDDEN_SEGMENTS 对齐）
    if name
        .split('.')
        .any(|s| matches!(s.to_ascii_lowercase().as_str(), "__proto__" | "constructor" | "prototype"))
    {
        return String::new();
    }
    match name {
        "clientIp" => ctx.client_ip.clone(),
        "method" => ctx.method.clone(),
        "path" => ctx.path.clone(),
        "host" => ctx.host.to_string(),
        "query" => ctx.query.clone(),
        _ => {
            if let Some(key) = name.strip_prefix("query.") {
                return query_value(&ctx.query, key);
            }
            // req.header.<name>：本期 redirect 目标模板常用；从原始请求头取值需在 from_request
            // 阶段缓存，当前 RequestContext 未保存完整请求头，返回空串（与 TS 未命中同义）。
            String::new()
        }
    }
}

/// 从 query 串取单个参数值（对齐 TS `resolveQuery` 的 URLSearchParams.get）。
fn query_value(query: &str, key: &str) -> String {
    if query.is_empty() || key.is_empty() {
        return String::new();
    }
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return percent_decode_basic(v);
            }
        }
    }
    String::new()
}

/// 极简 percent-decode（%XX → 字节），够 query 变量用；非法序列原样保留。
fn percent_decode_basic(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = hex_val(bytes[i + 1]);
            let l = hex_val(bytes[i + 2]);
            if let (Some(h), Some(l)) = (h, l) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 校验 redirect 目标（对齐 TS `sanitizeRedirectTarget`）：
/// - 只允许以 / 开头的站内相对路径（拒绝 //host）、或 http/https 绝对 URL；
/// - 拒绝控制字符、反斜杠、javascript:/data:/vbscript: 伪协议、超长目标。
fn sanitize_redirect_target(raw: &str) -> Option<Arc<str>> {
    const MAX_TARGET_LEN: usize = 2048;
    let text = raw.trim();
    if text.is_empty() || text.chars().count() > MAX_TARGET_LEN {
        return None;
    }
    if text.chars().any(|c| c.is_control()) {
        return None;
    }
    if text.contains('\\') {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("javascript:")
        || lower.starts_with("data:")
        || lower.starts_with("vbscript:")
    {
        return None;
    }
    if text.starts_with("//") {
        return None;
    }
    if text.starts_with('/') {
        return Some(Arc::from(text));
    }
    // http/https 绝对 URL：做最基础的协议校验（避免引入完整 URL 解析依赖）
    if lower.starts_with("http://") || lower.starts_with("https://") {
        // 必须带 host（协议后不能为空）
        let rest = text.split_once("://").map(|(_, r)| r).unwrap_or("");
        if !rest.is_empty() && !rest.starts_with('/') {
            return Some(Arc::from(text));
        }
    }
    None
}

/// 把改写后的头集合写回转发请求。
///
/// 语义：改写结果里**没有**的头会被删除（对应 `remove` 与 `FULL` 的整体替换语义），
/// 但受保护头（请求方向的 host/content-length、响应方向的 content-encoding 等）
/// 始终保留原值——转发协议头不能丢。
fn apply_rewritten_headers(
    out: &mut HeaderMap,
    next: &crate::rewrite::HeaderMap,
    direction: crate::rewrite::Direction,
) {
    let mut to_remove: Vec<HeaderName> = Vec::new();
    for name in out.keys() {
        let n = name.as_str();
        if is_hop_by_hop(n) || crate::rewrite::is_protected_header(direction, n) {
            continue;
        }
        if !next.contains_key(n) {
            to_remove.push(name.clone());
        }
    }
    for name in to_remove {
        out.remove(&name);
    }
    for (k, v) in next {
        if crate::rewrite::is_protected_header(direction, k) || is_hop_by_hop(k) {
            continue;
        }
        let (Ok(name), Ok(value)) = (
            HeaderName::try_from(k.as_str()),
            HeaderValue::try_from(v.as_str()),
        ) else {
            continue;
        };
        out.insert(name, value);
    }
}

/// `HeaderName` 在 http crate 内部始终是小写，直接比 `as_str()`，不需要再 lowercase。
fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
    )
}

fn content_len(headers: &HeaderMap) -> u64 {
    headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: &str, method: &str, path: &str, action: RuleAction) -> Rule {
        Rule {
            id: id.into(),
            match_method: method.into(),
            match_path: path.into(),
            action,
            enabled: true,
            rewrite_req_headers: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_steps: None,
        }
    }

    #[test]
    fn engine_state_replaces_rules_as_snapshot() {
        let state = EngineState::new("http://127.0.0.1:1".into());
        state.replace_rules(vec![
            rule("r1", "GET", "/drop", RuleAction::Drop),
            rule("r2", "*", "/deny", RuleAction::Deny),
        ]);
        assert_eq!(state.rule_count(), 2);

        let snapshot = state.rules.load();
        let mut out = MatchOutcome::default();
        snapshot.evaluate("GET", "/drop", &mut out);
        assert!(out.drop);
        assert_eq!(out.matched.len(), 1);
        assert_eq!(out.matched[0].as_ref(), "r1");

        // 整体替换后旧快照不再生效
        state.replace_rules(vec![]);
        assert_eq!(state.rule_count(), 0);
    }

    #[test]
    fn join_url_handles_slash_and_query() {
        assert_eq!(join_url("https://u.example/", "/a", ""), "https://u.example/a");
        assert_eq!(join_url("https://u.example", "a", "x=1"), "https://u.example/a?x=1");
        assert_eq!(join_url("https://u.example", "/", ""), "https://u.example/");
    }

    #[test]
    fn hop_by_hop_is_lowercase_insensitive_via_header_name() {
        // HeaderName 保证小写；这里直接验证判定表本身
        for h in ["connection", "transfer-encoding", "upgrade", "host"] {
            assert!(is_hop_by_hop(h), "{h} 应为 hop-by-hop");
        }
        for h in ["content-type", "x-forwarded-for", "cookie"] {
            assert!(!is_hop_by_hop(h), "{h} 应透传");
        }
    }
}
