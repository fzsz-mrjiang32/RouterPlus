use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{
    header, HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode,
};
use axum::response::IntoResponse;

use crate::cache::CacheEntry;
use crate::models::Site;
use crate::rules::Action;
use crate::state::{is_loopback, AppState};
use crate::store;
use crate::traffic::TrafficEvent;

/// 是否是逐跳头（RFC 7230 里不该跨代理转发的头）。
pub fn is_hop_by_hop(name: &str) -> bool {
    HOP_BY_HOP.contains(&name)
}

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

/// 从请求头或 URI 里取 Host 与端口（数据面与控制台 fallback 共用）。
pub fn host_port_of(headers: &HeaderMap, uri: &axum::http::Uri) -> (String, u16) {
    let raw = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| uri.authority().map(|a| a.to_string()))
        .unwrap_or_default();
    split_host_port(&raw)
}

/// 请求上下文：只用于日志与统计。
struct Ctx {
    ip: IpAddr,
    method: String,
    host: String,
    path: String,
    query: String,
    ua: String,
    req_bytes: u64,
    /// 请求头快照（敏感头已打码，C7.2）
    req_headers: String,
    /// 命中的规则 id
    rule_id: Option<i64>,
    /// 是否是协议升级请求（101 的观测由隧道在断开时统一记账）
    ws: bool,
    /// 入口地址 scheme://host：客户端实际请求的地址
    proxy_addr: String,
    /// TLS 协商版本（明文请求为空）
    tls_version: String,
    /// hit | miss | bypass
    cache_status: String,
    /// 边缘压缩算法（gzip / br），未压缩为空
    compressed: String,
    /// 单请求追踪号
    trace_id: String,
    /// 规则匹配链（JSON）
    rule_trace: String,
    /// 可回放的文本请求体
    req_body: String,
    req_body_captured: bool,
    /// ISO-3166 alpha-2；空 = unknown
    country: String,
    /// 自治系统号；0 = unknown
    asn: i64,
    /// 爬虫评分 0–100
    bot_score: i32,
    /// AS 组织（unknown 为空）
    asn_org: String,
    /// 评分分项：为什么是这个分
    bot_components: Vec<crate::bot::Component>,
}

/// 数据面入口：axum 路由的 fallback，处理除管理面以外的全部请求。
pub async fn handle(State(st): State<Arc<AppState>>, mut req: Request<Body>) -> Response<Body> {
    let started = Instant::now();
    // 协议升级（WebSocket 等）要在拆分请求前登记，hyper 才能在响应 101 后交出连接
    let client_upgrade = if crate::upgrade::is_upgrade(req.headers()) {
        Some(hyper::upgrade::on(&mut req))
    } else {
        None
    };
    let (mut parts, body) = req.into_parts();

    let peer = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    // 真实客户端 IP：只有来自可信反代的 X-Forwarded-For 才采信
    let ip = st.client_ip(peer, &parts.headers);
    let method = parts.method.clone();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().unwrap_or("").to_string();
    let (host, port) = host_port_of(&parts.headers, &parts.uri);
    let ua = parts
        .headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let req_bytes = parts
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    // 入口地址与 TLS 版本：客户端请求的 scheme://host + 监听器注入的握手结果
    let tls_version = parts
        .extensions
        .get::<crate::state::TlsInfo>()
        .map(|t| t.version.clone())
        .unwrap_or_default();
    let scheme = if parts.extensions.get::<crate::state::TlsInfo>().is_some() {
        "https"
    } else {
        "http"
    };
    let requested_host = parts
        .headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .or_else(|| parts.uri.authority().map(|a| a.to_string()))
        .unwrap_or_else(|| host.clone());

    // GeoIP 与爬虫评分：只读本地库，查不到就是 unknown（放行）。
    // 控制台与管理面不经过这里，环回/私网地址在 geo::skip 里直接跳过。
    let now = store::now();
    let (geo, fresh) = st.geo.load().lookup(ip, now);
    let (country, asn, asn_org) = match &geo {
        Some(info) => (info.country.clone(), info.asn, info.asn_org.clone()),
        None => (String::new(), 0, String::new()),
    };
    if let Some(info) = &geo {
        // 只有本次新查到的才落库：缓存命中再写一遍会把连接池打满
        if fresh {
            crate::geo::persist(&st.writer_db, ip, info);
        }
    } else {
        // 本地库查不到：投递一次异步补询（不等待、不影响本次放行）
        st.enrich_geo(ip);
    }
    let (bot_score, bot_components) = crate::bot::score_with_components(&ua, &st.rt().bot_scores());

    let mut ctx = Ctx {
        ip,
        method: method.to_string(),
        host: host.clone(),
        path: path.clone(),
        query: query.clone(),
        ua,
        req_bytes,
        req_headers: headers_json(&parts.headers),
        rule_id: None,
        ws: client_upgrade.is_some(),
        proxy_addr: format!("{scheme}://{requested_host}"),
        tls_version,
        cache_status: "bypass".into(),
        compressed: String::new(),
        trace_id: crate::traffic::new_trace_id(),
        rule_trace: "[]".into(),
        req_body: String::new(),
        req_body_captured: false,
        country,
        asn,
        bot_score,
        asn_org,
        bot_components,
    };

    // 0.5) ACME HTTP-01 挑战（ADR 0007）：在封禁闸门之前应答——
    // 校验器可能来自任何 IP，挑战路径不能被误伤；token 只在订单生命周期内有效。
    if let Some(token) = path
        .strip_prefix("/.well-known/acme-challenge/")
        .filter(|t| !t.is_empty() && !t.contains('/'))
    {
        if let Some(ka) = st.acme_challenges.load().get(token) {
            let resp = text_response(StatusCode::OK, ka);
            return finish(&st, &ctx, resp, None, false, started, None).await;
        }
    }

    // 1) 封禁闸门（默认放行环回，可用 ban_allow_loopback=false 关掉）
    let loopback_exempt = is_loopback(ip) && st.rt().ban_allow_loopback;
    if !loopback_exempt {
        let now = store::now();
        if let Some(entry) = st.bans.load().check(ip, now).cloned() {
            let id = entry.id;
            let st2 = st.clone();
            tokio::spawn(async move {
                let _ = sqlx::query("UPDATE bans SET hits = hits + 1 WHERE id = ?")
                    .bind(id)
                    .execute(&st2.db)
                    .await;
            });
            let mut resp = text_response(StatusCode::FORBIDDEN, "该 IP 已被封禁");
            if entry.method == "drop" {
                resp.headers_mut()
                    .insert(header::CONNECTION, HeaderValue::from_static("close"));
            }
            return finish(&st, &ctx, resp, None, true, started, None).await;
        }
    }

    // 1.5) Under Attack 闸门：封禁之后、站点之前；白名单先放行
    let tls = !ctx.tls_version.is_empty();
    let secure = st.request_is_https(peer, &parts.headers, tls);
    if let Some(resp) = crate::attack::gate(&st, ip, &path, &parts.headers, secure) {
        return finish(&st, &ctx, resp, None, true, started, None).await;
    }

    // 2) 站点匹配；Pages 命中时由 Pages 接手（此时规则只按全局作用域评估）
    let page = st.pages.load().match_host(&host).cloned();
    let site = if page.is_some() {
        None
    } else {
        st.sites.load().match_host(&host, port).cloned()
    };
    // Pages 绑了站点就按该站点的规则链评估；没绑（全局）只评估全局规则
    let site_id = match &page {
        Some(p) => p.site_id,
        None => site.as_ref().map(|s| s.id),
    };

    // 3) 规则匹配（block / redirect / mock / proxy 改写上游）
    let mut upstream_override: Option<String> = None;
    let rules = st.rules.load();
    let meta = crate::rules::RequestMeta {
        ip,
        path: &path,
        query: &query,
        ua: &ctx.ua,
        country: &ctx.country,
        asn: ctx.asn,
        bot_score: ctx.bot_score,
    };
    let (winning, mut trace) = rules.trace_with(site_id, method.as_str(), &meta, false);
    let winning = winning.cloned();
    if let Some(last) = trace.last_mut() {
        if last.matched {
            last.executed = true;
        }
    }
    // 改写步骤（ADR 0006）：只对 proxy 生效。生效前暂不落 trace——
    // 应用/跳过的结果要等执行点才知道；其他动作在这里就把「跳过」写清楚。
    let pending_rewrite = winning
        .as_ref()
        .filter(|r| r.action == Action::Proxy && !r.rewrite.is_empty())
        .cloned();
    if pending_rewrite.is_none() {
        let notes = match winning.as_ref().filter(|r| !r.rewrite.is_empty()) {
            Some(r) => r
                .rewrite
                .iter()
                .map(|s| {
                    format!(
                        "{}（跳过：动作 {} 不回源）",
                        s.describe(),
                        rule_action_name(r.action)
                    )
                })
                .collect(),
            None => Vec::new(),
        };
        ctx.rule_trace = trace_with_rewrite(&mut trace, notes);
    }
    if let Some(rule) = &winning {
        ctx.rule_id = Some(rule.id);
        match rule.action {
            Action::Block => {
                let resp = text_response(StatusCode::FORBIDDEN, "请求被规则拦截");
                return finish(&st, &ctx, resp, site_id, true, started, None).await;
            }
            Action::Redirect => {
                let code = if (300..400).contains(&rule.status) {
                    rule.status
                } else {
                    302
                };
                let location = if rule.target.is_empty() {
                    "/"
                } else {
                    rule.target.as_str()
                };
                let resp = Response::builder()
                    .status(StatusCode::from_u16(code).unwrap_or(StatusCode::FOUND))
                    .header(header::LOCATION, location)
                    .body(Body::empty())
                    .unwrap_or_else(|_| Response::new(Body::empty()));
                return finish(&st, &ctx, resp, site_id, false, started, None).await;
            }
            Action::Mock => {
                let code = if (200..600).contains(&rule.status) {
                    rule.status
                } else {
                    200
                };
                let resp = Response::builder()
                    .status(StatusCode::from_u16(code).unwrap_or(StatusCode::OK))
                    .header(header::CONTENT_TYPE, mock_content_type(&rule.target))
                    .body(Body::from(rule.target.clone()))
                    .unwrap_or_else(|_| Response::new(Body::empty()));
                return finish(&st, &ctx, resp, site_id, false, started, None).await;
            }
            Action::Proxy if rule.target.starts_with("http") => {
                upstream_override = Some(rule.target.clone());
            }
            _ => {}
        }
    }

    // 4.5) Pages：静态文件运行时（只 GET/HEAD，不列目录，SPA 兜底）
    if let Some(page) = &page {
        if let Some(rule) = &pending_rewrite {
            ctx.rule_trace = trace_with_rewrite(
                &mut trace,
                skipped_rewrite_notes(rule, "Pages 接管，改写不适用"),
            );
        }
        if client_upgrade.is_some() {
            let resp = text_response(StatusCode::METHOD_NOT_ALLOWED, "Pages 不支持协议升级");
            return finish(&st, &ctx, resp, None, false, started, None).await;
        }
        let root = crate::files::root(&st.cfg.data_dir);
        let resp = crate::pages::serve(&root, page, &method, &path);
        let resp = crate::compress::maybe_compress(&st, &parts.headers, resp).await;
        ctx.compressed = compression_of(&resp);
        if resp.headers().get("x-compressed").is_some() {
            st.metrics.inc(&st.metrics.compressed);
        }
        return finish(&st, &ctx, resp, site_id, false, started, None).await;
    }

    // 5) 需要站点才能继续
    let Some(site) = site else {
        if let Some(rule) = &pending_rewrite {
            ctx.rule_trace =
                trace_with_rewrite(&mut trace, skipped_rewrite_notes(rule, "没有站点，不回源"));
        }
        let resp = text_response(StatusCode::NOT_FOUND, "未匹配到站点");
        return finish(&st, &ctx, resp, None, false, started, None).await;
    };

    // 6) 协议升级：交给隧道模块，缓存/压缩都不参与
    if let Some(up) = client_upgrade {
        if let Some(rule) = &pending_rewrite {
            ctx.rule_trace = trace_with_rewrite(
                &mut trace,
                skipped_rewrite_notes(rule, "协议升级不执行改写"),
            );
        }
        st.metrics.inc(&st.metrics.upgrades);
        let resp = crate::upgrade::tunnel(&st, &parts, &site, up, ip, &ctx.ua).await;
        return finish(&st, &ctx, resp, Some(site.id), false, started, None).await;
    }

    // 6.5) 请求改写（ADR 0006）：在缓存查找与回源之前，改写后的路径参与缓存键与上游 URL
    let mut eff_path = path.clone();
    let mut resp_pending: Vec<crate::rewrite::Step> = Vec::new();
    let mut rewrite_notes: Vec<String> = Vec::new();
    if let Some(rule) = &pending_rewrite {
        let outcome = crate::rewrite::apply_request(
            &rule.rewrite,
            &path,
            rule.match_path.trim(),
            &mut parts.headers,
        );
        if let Some(p) = outcome.new_path {
            eff_path = p;
        }
        resp_pending = outcome.pending;
        rewrite_notes = outcome.notes;
        ctx.rule_trace = trace_with_rewrite(&mut trace, rewrite_notes.clone());
    }

    // 7) 响应缓存（仅匿名 GET、站点开启缓存）
    let cache_key = format!("{}|{}|{}", host, eff_path, query);
    let cacheable_req = method == Method::GET
        && site.cache_enabled
        && !parts.headers.contains_key(header::AUTHORIZATION)
        && !parts.headers.contains_key(header::COOKIE)
        && !parts.headers.contains_key(header::RANGE);
    if cacheable_req {
        if let Some(entry) = st.cache.get(&cache_key, &parts.headers) {
            st.metrics.inc(&st.metrics.cache_hits);
            ctx.cache_status = "hit".into();
            let resp = cached_response(&entry);
            let resp = crate::compress::maybe_compress(&st, &parts.headers, resp).await;
            ctx.compressed = compression_of(&resp);
            if resp.headers().get("x-compressed").is_some() {
                st.metrics.inc(&st.metrics.compressed);
            }
            return finish(&st, &ctx, resp, Some(site.id), false, started, None).await;
        }
    }

    // 8) 回源（先把可回放的文本请求体留一份，再交给转发）
    let (body, req_body, req_body_captured) = capture_request_body(&st, &parts.headers, body).await;
    ctx.req_body = req_body;
    ctx.req_body_captured = req_body_captured;
    // 8.5) 空上游短路（T04）：整站跳转 / 纯页面站点可以留空上游，
    // 但不能拼出 `http://:80` 这种坏 URL——直接给一个说得清的 502。
    let base = match upstream_override {
        Some(target) => target,
        None => {
            if site.upstream_host.trim().is_empty() {
                if let Some(rule) = &pending_rewrite {
                    ctx.rule_trace = trace_with_rewrite(
                        &mut trace,
                        skipped_rewrite_notes(rule, "上游未配置，不回源"),
                    );
                }
                tracing::debug!("站点 #{} 没有配置上游，请求 {} 短路为 502", site.id, path);
                let resp = text_response(StatusCode::BAD_GATEWAY, "upstream_not_configured");
                return finish(&st, &ctx, resp, Some(site.id), false, started, None).await;
            }
            site_base(&site)
        }
    };
    let upstream_url = join_upstream(&base, &eff_path, &query);
    let upstream_started = Instant::now();
    // 入口 scheme：客户端怎么进来的就怎么说，与上游是 http 还是 https 无关（S-04）
    let client_scheme = if secure { "https" } else { "http" };
    let mut resp = match forward(
        &st,
        &parts.method,
        &parts.headers,
        body,
        &upstream_url,
        ClientRef {
            ip,
            host: &requested_host,
            scheme: client_scheme,
        },
    )
    .await
    {
        Ok(r) => r,
        Err(e) => {
            st.metrics.inc(&st.metrics.upstream_errors);
            tracing::warn!("回源失败 {upstream_url}：{e}");
            if let Some(rule) = &pending_rewrite {
                let mut notes = rewrite_notes;
                notes.extend(
                    rule.rewrite
                        .iter()
                        .filter(|s| {
                            matches!(
                                s,
                                crate::rewrite::Step::RespHeader { .. }
                                    | crate::rewrite::Step::RespStatus { .. }
                            )
                        })
                        .map(|s| format!("{}（跳过：回源失败）", s.describe())),
                );
                ctx.rule_trace = trace_with_rewrite(&mut trace, notes);
            }
            let resp = text_response(StatusCode::BAD_GATEWAY, "upstream_error");
            return finish(&st, &ctx, resp, Some(site.id), false, started, None).await;
        }
    };

    let upstream_ms = upstream_started.elapsed().as_millis() as u64;
    // 9) 响应改写（ADR 0006）：在写缓存与压缩之前，缓存里存的是改写后的响应
    if !resp_pending.is_empty() {
        rewrite_notes.extend(crate::rewrite::apply_response(&resp_pending, &mut resp));
        ctx.rule_trace = trace_with_rewrite(&mut trace, rewrite_notes);
    }
    // 10) 可缓存的 200 响应：缓冲 + 写缓存（只在 Content-Length 已知且不超上限时做，避免截断流）
    let (mut resp, bytes_out) =
        maybe_cache(&st, &site, cacheable_req, &cache_key, resp, &parts.headers).await;
    if cacheable_req {
        st.metrics.inc(&st.metrics.cache_misses);
        ctx.cache_status = "miss".into();
    }
    // 出站压缩：缓存里存原文，这里按客户端协商结果现压
    resp = crate::compress::maybe_compress(&st, &parts.headers, resp).await;
    ctx.compressed = compression_of(&resp);
    if resp.headers().get("x-compressed").is_some() {
        st.metrics.inc(&st.metrics.compressed);
    }
    // 补上 X-Cache 标记（缓存命中在 cached_response 里已经写过 HIT）
    if ctx.cache_status == "miss" {
        resp.headers_mut()
            .insert("x-cache", HeaderValue::from_static("MISS"));
    }
    let _ = bytes_out;
    finish(
        &st,
        &ctx,
        resp,
        Some(site.id),
        false,
        started,
        Some(upstream_ms),
    )
    .await
}

/// 客户端侧事实（S-03 / S-04）：真实来源 IP、入口 Host（含端口）、入口 scheme。
/// 转发头一律以这三个值为准重写，客户端自带的相关头不采信。
#[derive(Clone, Copy, Debug)]
pub struct ClientRef<'a> {
    pub ip: IpAddr,
    pub host: &'a str,
    pub scheme: &'a str,
}

async fn forward(
    st: &Arc<AppState>,
    method: &Method,
    headers: &HeaderMap,
    body: Body,
    url: &str,
    client: ClientRef<'_>,
) -> anyhow::Result<Response<Body>> {
    let uri: axum::http::Uri = url.parse()?;
    let mut builder = Request::builder().method(method.clone()).uri(uri);
    *builder.headers_mut().unwrap() = forward_headers(headers, client);
    let req = builder.body(body)?;
    let resp = st.http.request(req).await?;
    let (parts, incoming) = resp.into_parts();
    let mut out = Response::builder().status(parts.status);
    {
        let h = out.headers_mut().unwrap();
        for (k, v) in parts.headers.iter() {
            if HOP_BY_HOP.contains(&k.as_str()) {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
    }
    Ok(out.body(Body::new(incoming))?)
}

/// 组装发往上游的请求头（S-03 / S-04）：
///
/// - 逐跳头 + `Connection` 点名的头 + `Host` / `Content-Length` 一律剥掉；
/// - **来源信息一律重写**：`X-Real-IP` / `X-Forwarded-For` / `Forwarded` 取真实客户端 IP，
///   `X-Forwarded-Proto` 取**入口** scheme，`X-Forwarded-Host` 取完整 Host（含端口）。
///   这几条不能只剥不写，也不能原样透传——上游信任它们时可以据此伪造来源 IP 或协议。
fn forward_headers(headers: &HeaderMap, client: ClientRef<'_>) -> HeaderMap {
    // RFC 7230 6.1：Connection 里点名的头也是逐跳头，必须剥掉
    let connection_named = connection_listed(headers);
    let mut hdrs = HeaderMap::new();
    for (k, v) in headers {
        let name = k.as_str();
        if HOP_BY_HOP.contains(&name)
            || connection_named.iter().any(|n| n == name)
            || name == "host"
            || name == "content-length"
            || name == "x-forwarded-for"
            || name == "x-real-ip"
            || name == "x-forwarded-proto"
            || name == "x-forwarded-host"
            || name == "forwarded"
        {
            continue;
        }
        hdrs.append(k.clone(), v.clone());
    }
    // 上游按 Host 做虚拟主机路由，X-Forwarded-Host 带完整 Host（含端口，S-04）
    if let Ok(v) = HeaderValue::from_str(client.host) {
        hdrs.insert(HeaderName::from_static("x-forwarded-host"), v);
    }
    // 本进程是边缘入口：X-Real-IP / X-Forwarded-For 由自己写，客户端自带的一律丢弃，
    // 否则上游信任该头时可以被任意伪造来源 IP。
    if let Ok(v) = HeaderValue::from_str(&client.ip.to_string()) {
        hdrs.insert(HeaderName::from_static("x-real-ip"), v.clone());
        hdrs.insert(HeaderName::from_static("x-forwarded-for"), v);
    }
    // RFC 7239 的 Forwarded 同理：按同一个口径重写，而不是原样透传
    if let Ok(v) = HeaderValue::from_str(&forwarded_value(client.ip, client.scheme)) {
        hdrs.insert(HeaderName::from_static("forwarded"), v);
    }
    // 入口 scheme：客户端是明文进来就是 http，哪怕上游是 https（S-04）
    hdrs.insert(
        HeaderName::from_static("x-forwarded-proto"),
        HeaderValue::from_static(if client.scheme.eq_ignore_ascii_case("https") {
            "https"
        } else {
            "http"
        }),
    );
    hdrs
}

/// RFC 7239 口径的 `Forwarded` 值：`for=<client_ip>;proto=<入口 scheme>`。
/// IPv6 必须带方括号并加引号，否则上游按 `:` 切分会解析错。
pub fn forwarded_value(client_ip: IpAddr, client_scheme: &str) -> String {
    let proto = if client_scheme.eq_ignore_ascii_case("https") {
        "https"
    } else {
        "http"
    };
    match client_ip {
        IpAddr::V4(v4) => format!("for={v4};proto={proto}"),
        IpAddr::V6(v6) => format!("for=\"[{v6}]\";proto={proto}"),
    }
}

/// `Connection: keep-alive, X-Secret` → `["x-secret"]`（小写）。
fn connection_listed(headers: &HeaderMap) -> Vec<String> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && s != "close" && s != "keep-alive")
        .collect()
}

async fn maybe_cache(
    st: &Arc<AppState>,
    site: &Site,
    cacheable_req: bool,
    key: &str,
    resp: Response<Body>,
    req_headers: &HeaderMap,
) -> (Response<Body>, u64) {
    let status = resp.status();
    let headers = resp.headers().clone();
    let has_set_cookie = headers.contains_key(header::SET_COOKIE);
    let vary_names = vary_names(&headers);
    let content_length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());

    let body_limit = st.rt().cache_max_body_bytes;
    // 上游已经压过的响应不进共享缓存：缓存键不含 Accept-Encoding，
    // 存进去就会把某一种编码发给不接受它的客户端。
    let want_cache = cacheable_req
        && status == StatusCode::OK
        && !has_set_cookie
        && !headers.contains_key(header::CONTENT_ENCODING)
        && vary_names.is_some()
        && content_length
            .map(|n| n <= body_limit as u64)
            .unwrap_or(false);

    if !want_cache {
        let bytes_out = content_length.unwrap_or(0);
        return (resp, bytes_out);
    }

    let (parts, body) = resp.into_parts();
    let limit = body_limit;
    match axum::body::to_bytes(body, limit).await {
        Ok(bytes) => {
            let len = bytes.len() as u64;
            let ttl = std::time::Duration::from_secs(site.cache_ttl.max(1) as u64);
            let stored_headers: Vec<(HeaderName, HeaderValue)> = parts
                .headers
                .iter()
                .filter(|(k, _)| !HOP_BY_HOP.contains(&k.as_str()) && *k != header::CONTENT_LENGTH)
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            st.cache.insert(
                key.to_string(),
                vary_names.unwrap_or_default(),
                req_headers,
                CacheEntry {
                    status: parts.status,
                    headers: stored_headers,
                    body: bytes.clone(),
                    stored: Instant::now(),
                    expires: Instant::now() + ttl,
                },
            );
            let mut out = Response::builder().status(parts.status);
            {
                let h = out.headers_mut().unwrap();
                for (k, v) in parts.headers.iter() {
                    if HOP_BY_HOP.contains(&k.as_str()) {
                        continue;
                    }
                    h.append(k.clone(), v.clone());
                }
            }
            (
                out.body(Body::from(bytes))
                    .unwrap_or_else(|_| Response::new(Body::empty())),
                len,
            )
        }
        Err(e) => {
            tracing::warn!("缓存缓冲失败：{e}");
            (text_response(StatusCode::BAD_GATEWAY, "upstream_error"), 0)
        }
    }
}

/// 解析响应 `Vary`：`None` 表示不可缓存（`Vary: *` 或非法值），`Some(vec)` 是参与变体的请求头。
fn vary_names(headers: &HeaderMap) -> Option<Vec<HeaderName>> {
    let mut names = Vec::new();
    for v in headers.get_all(header::VARY).iter() {
        let Ok(s) = v.to_str() else {
            return None;
        };
        for part in s.split(',') {
            let part = part.trim();
            if part == "*" {
                return None;
            }
            if part.is_empty() {
                continue;
            }
            match HeaderName::from_bytes(part.as_bytes()) {
                Ok(n) => names.push(n),
                Err(_) => return None,
            }
        }
    }
    Some(names)
}

fn cached_response(entry: &CacheEntry) -> Response<Body> {
    let mut out = Response::builder().status(entry.status);
    {
        let h = out.headers_mut().unwrap();
        for (k, v) in &entry.headers {
            h.append(k.clone(), v.clone());
        }
        let age = entry.age_secs(Instant::now()).to_string();
        if let Ok(v) = HeaderValue::from_str(&age) {
            h.insert(header::AGE, v);
        }
        h.insert("x-cache", HeaderValue::from_static("HIT"));
        if let Ok(v) = HeaderValue::from_str(&entry.body.len().to_string()) {
            h.insert(header::CONTENT_LENGTH, v);
        }
    }
    out.body(Body::from(entry.body.clone()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// 统一收尾：指标 → 证据采集（头 + 可缓冲的响应体）→ 发流量事件。
///
/// 证据只对「文本类 + 长度已知 + 不超过 capture_max_bytes」的响应缓冲，
/// 其余保持流式转发，避免为了观测把大文件读进内存（C6.3）。
#[allow(clippy::too_many_arguments)]
async fn finish(
    st: &Arc<AppState>,
    ctx: &Ctx,
    resp: Response<Body>,
    site_id: Option<i64>,
    blocked: bool,
    started: Instant,
    upstream_ms: Option<u64>,
) -> Response<Body> {
    let status = resp.status().as_u16();
    let bytes_out = resp
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    st.metrics.inc(&st.metrics.requests);
    if blocked {
        st.metrics.inc(&st.metrics.blocked);
    }
    st.metrics.add(&st.metrics.bytes_in, ctx.req_bytes);
    st.metrics.add(&st.metrics.bytes_out, bytes_out);

    // 101 只代表「隧道已建立」；真正的流量与时长由 upgrade::trace_tunnel 在断开时写，
    // 这里再写一条 ws=false 的记录会变成重复且时长为 0 的噪音。
    if ctx.ws {
        return resp;
    }

    let resp_headers = headers_json(resp.headers());
    let (mut resp, resp_body) = capture_body(st, resp).await;
    // 追踪号回写响应头：出问题时报一个号就能反查到这条摘要
    if let Ok(v) = HeaderValue::from_str(&ctx.trace_id) {
        resp.headers_mut().insert("x-trace-id", v);
    }

    let total_ms = started.elapsed().as_millis() as u64;
    let timings = serde_json::json!({
        "totalMs": total_ms,
        "upstreamMs": upstream_ms,
    })
    .to_string();
    let detail = crate::traffic::DetailPayload {
        geo: serde_json::json!({
            "country": ctx.country,
            "asn": ctx.asn,
            "asnOrg": ctx.asn_org,
            "unknown": ctx.country.is_empty() && ctx.asn == 0,
            "botScore": ctx.bot_score,
            "botComponents": ctx.bot_components,
        })
        .to_string(),
        req_headers: ctx.req_headers.clone(),
        resp_headers,
        resp_body: resp_body.unwrap_or_default(),
        timings,
        rule_trace: ctx.rule_trace.clone(),
        req_body: ctx.req_body.clone(),
        req_body_captured: ctx.req_body_captured,
    };

    let event = TrafficEvent {
        ts: store::now(),
        ip: ctx.ip,
        method: ctx.method.clone(),
        host: ctx.host.clone(),
        path: ctx.path.clone(),
        query: ctx.query.clone(),
        status,
        bytes_in: ctx.req_bytes,
        bytes_out,
        duration_ms: total_ms,
        site_id,
        blocked,
        ua: ctx.ua.clone(),
        rule_id: ctx.rule_id,
        ws: false,
        proxy_addr: ctx.proxy_addr.clone(),
        tls_version: ctx.tls_version.clone(),
        cache_status: ctx.cache_status.clone(),
        compressed: ctx.compressed.clone(),
        upstream_ms: upstream_ms.unwrap_or(0),
        trace_id: ctx.trace_id.clone(),
        replayed_from: None,
        country: ctx.country.clone(),
        asn: ctx.asn,
        bot_score: ctx.bot_score,
        detail: Some(detail),
    };
    crate::traffic::emit(&st.traffic_tx, &st.metrics, event);
    resp
}

/// mock 响应体的 Content-Type：按内容判断，而不是一律 JSON。
fn mock_content_type(body: &str) -> &'static str {
    let text = body.trim_start();
    if text.starts_with("<?xml") {
        return "application/xml; charset=utf-8";
    }
    if text.starts_with('<') {
        return "text/html; charset=utf-8";
    }
    if text.starts_with('{') || text.starts_with('[') {
        return "application/json; charset=utf-8";
    }
    "text/plain; charset=utf-8"
}

/// 边缘实际使用的压缩算法：只认自己写的 x-compressed，避免把上游自带的 gzip 记成我们的。
fn compression_of(resp: &Response<Body>) -> String {
    resp.headers()
        .get("x-compressed")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

/// 敏感头一律打码：证据层不能变成凭据泄漏源（C7.2）。
fn headers_json(headers: &HeaderMap) -> String {
    const SECRET: [&str; 6] = [
        "authorization",
        "cookie",
        "set-cookie",
        "proxy-authorization",
        "x-api-key",
        "x-auth-token",
    ];
    let list: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| {
            let name = k.as_str().to_ascii_lowercase();
            let value = if SECRET.contains(&name.as_str()) {
                "***".to_string()
            } else {
                v.to_str()
                    .map(str::to_string)
                    .unwrap_or_else(|_| format!("<{} bytes>", v.as_bytes().len()))
            };
            (name, value)
        })
        .collect();
    serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_string())
}

/// 文本类请求体才缓冲：用于回放。长度未知（chunked）或二进制一律不采集，
/// 回放时对这类请求会明确拒绝，而不是悄悄改成空 body。
async fn capture_request_body(
    st: &Arc<AppState>,
    headers: &HeaderMap,
    body: Body,
) -> (Body, String, bool) {
    let textish = is_textish(
        headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
    );
    let limit = st.rt().capture_max_bytes;
    let len = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok());
    let Some(len) = len else {
        return (body, String::new(), false);
    };
    if !textish || len == 0 || len > limit {
        return (body, String::new(), false);
    }
    match axum::body::to_bytes(body, limit).await {
        Ok(bytes) => match String::from_utf8(bytes.to_vec()) {
            Ok(text) => (Body::from(bytes), text, true),
            Err(_) => (Body::from(bytes), String::new(), false),
        },
        Err(e) => {
            tracing::warn!("请求体采集失败：{e}");
            (Body::empty(), String::new(), false)
        }
    }
}

fn is_textish(content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    ct.starts_with("text/")
        || ct.contains("json")
        || ct.contains("xml")
        || ct.contains("javascript")
        || ct.contains("x-www-form-urlencoded")
}

/// 只有文本类、长度已知且不超过上限的响应才缓冲成证据；返回原响应（重建）。
async fn capture_body(
    st: &Arc<AppState>,
    resp: Response<Body>,
) -> (Response<Body>, Option<String>) {
    let limit = st.rt().capture_max_bytes;
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let textish = is_textish(&ct);
    let len = resp
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok());
    let Some(len) = len else {
        return (resp, None);
    };
    if !textish || len == 0 || len > limit {
        return (resp, None);
    }
    let (parts, body) = resp.into_parts();
    match axum::body::to_bytes(body, limit).await {
        Ok(bytes) => {
            let text = String::from_utf8_lossy(&bytes).to_string();
            let mut out = Response::builder().status(parts.status);
            {
                let h = out.headers_mut().unwrap();
                for (k, v) in parts.headers.iter() {
                    h.append(k.clone(), v.clone());
                }
            }
            (
                out.body(Body::from(bytes))
                    .unwrap_or_else(|_| Response::new(Body::empty())),
                Some(text),
            )
        }
        Err(e) => {
            tracing::warn!("证据采集失败（响应体超限）：{e}");
            (
                text_response(StatusCode::BAD_GATEWAY, "upstream_error"),
                None,
            )
        }
    }
}

fn site_base(site: &Site) -> String {
    let path = site.upstream_path.trim_end_matches('/');
    format!(
        "{}://{}:{}{}",
        site.upstream_scheme, site.upstream_host, site.upstream_port, path
    )
}

fn join_upstream(base: &str, path: &str, query: &str) -> String {
    let base = base.trim_end_matches('/');
    let mut url = format!("{base}{path}");
    if !query.is_empty() {
        url.push('?');
        url.push_str(query);
    }
    url
}

fn split_host_port(raw: &str) -> (String, u16) {
    let raw = raw.trim();
    if let Some((h, p)) = raw.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.trim_matches(['[', ']']).to_ascii_lowercase(), port);
        }
    }
    (raw.trim_matches(['[', ']']).to_ascii_lowercase(), 80)
}

fn text_response(status: StatusCode, msg: &str) -> Response<Body> {
    let body = serde_json::json!({ "error": msg }).to_string();
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        body,
    )
        .into_response()
}

/// 序列化匹配链：只保留前 50 步，改写 note 挂到命中的那一步（ADR 0006）。
fn trace_with_rewrite(trace: &mut Vec<crate::rules::TraceStep>, notes: Vec<String>) -> String {
    trace.truncate(50);
    if let Some(last) = trace.last_mut() {
        if last.matched {
            last.rewrite = notes;
        }
    }
    serde_json::to_string(trace).unwrap_or_else(|_| "[]".into())
}

/// 改写没有执行时的整链「跳过」note：要么生效要么给原因，不静默失败。
fn skipped_rewrite_notes(rule: &crate::rules::CompiledRule, reason: &str) -> Vec<String> {
    rule.rewrite
        .iter()
        .map(|s| format!("{}（跳过：{reason}）", s.describe()))
        .collect()
}

fn rule_action_name(action: crate::rules::Action) -> &'static str {
    match action {
        crate::rules::Action::Block => "block",
        crate::rules::Action::Redirect => "redirect",
        crate::rules::Action::Mock => "mock",
        crate::rules::Action::Proxy => "proxy",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mock_content_type_matches_body() {
        assert_eq!(
            mock_content_type("{\"ok\":true}"),
            "application/json; charset=utf-8"
        );
        assert_eq!(
            mock_content_type("[1,2]"),
            "application/json; charset=utf-8"
        );
        assert_eq!(mock_content_type("<h1>hi</h1>"), "text/html; charset=utf-8");
        assert_eq!(
            mock_content_type("<?xml version=\"1.0\"?><a/>"),
            "application/xml; charset=utf-8"
        );
        assert_eq!(mock_content_type("hello"), "text/plain; charset=utf-8");
    }

    #[test]
    fn host_port_parsing() {
        assert_eq!(split_host_port("example.com"), ("example.com".into(), 80));
        assert_eq!(
            split_host_port("Example.com:8080"),
            ("example.com".into(), 8080)
        );
        assert_eq!(split_host_port("[::1]:8443"), ("::1".into(), 8443));
    }

    #[test]
    fn forwarded_proto_uses_client_scheme_not_upstream() {
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        let mut hdrs_in = HeaderMap::new();
        hdrs_in.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        hdrs_in.insert("x-real-ip", HeaderValue::from_static("8.8.8.8"));
        hdrs_in.insert("forwarded", HeaderValue::from_static("for=8.8.8.8"));
        hdrs_in.insert("x-slack", HeaderValue::from_static("keep"));

        // 入口是明文 http：哪怕这次回源打的是 https 上游，也要说 http（S-04）
        let out = forward_headers(
            &hdrs_in,
            ClientRef {
                ip,
                host: "demo.local:8080",
                scheme: "http",
            },
        );
        assert_eq!(out["x-forwarded-proto"], "http");
        assert_eq!(out["x-real-ip"], "203.0.113.9");
        assert_eq!(out["x-forwarded-for"], "203.0.113.9");
        assert_eq!(out["forwarded"], "for=203.0.113.9;proto=http");
        assert_eq!(out["x-forwarded-host"], "demo.local:8080", "带端口");
        assert_eq!(out["x-slack"], "keep", "普通请求头照旧转发");

        // 入口是 https 才说 https
        let tls = forward_headers(
            &hdrs_in,
            ClientRef {
                ip,
                host: "demo.local",
                scheme: "https",
            },
        );
        assert_eq!(tls["x-forwarded-proto"], "https");
        assert!(String::from_utf8_lossy(tls["forwarded"].as_bytes()).contains("proto=https"));
    }

    /// 逐跳头、Connection 点名头与框架自管头必须从出向请求里消失，
    /// 来源头一律按真实客户端重写，普通业务头照旧透传。
    #[test]
    fn forward_headers_strips_hop_by_hop_and_connection_named() {
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        let mut hdrs_in = HeaderMap::new();
        hdrs_in.insert(
            "connection",
            HeaderValue::from_static("x-secret, keep-alive"),
        );
        hdrs_in.insert("x-secret", HeaderValue::from_static("leak"));
        hdrs_in.insert("keep-alive", HeaderValue::from_static("timeout=5"));
        hdrs_in.insert("te", HeaderValue::from_static("trailers"));
        hdrs_in.insert("host", HeaderValue::from_static("evil.local"));
        hdrs_in.insert("content-length", HeaderValue::from_static("999"));
        hdrs_in.insert("x-forwarded-for", HeaderValue::from_static("8.8.8.8"));
        hdrs_in.insert("x-real-ip", HeaderValue::from_static("8.8.8.8"));
        hdrs_in.insert("forwarded", HeaderValue::from_static("for=8.8.8.8"));
        hdrs_in.insert("x-keep", HeaderValue::from_static("yes"));

        let out = forward_headers(
            &hdrs_in,
            ClientRef {
                ip,
                host: "real.local",
                scheme: "http",
            },
        );
        for key in [
            "connection",
            "x-secret",
            "keep-alive",
            "te",
            "host",
            "content-length",
        ] {
            assert!(!out.contains_key(key), "`{key}` 不应透传给上游");
        }
        assert_eq!(out["x-keep"], "yes");
        assert_eq!(out["x-real-ip"], "203.0.113.9");
        assert_eq!(out["x-forwarded-for"], "203.0.113.9");
        assert_eq!(out["forwarded"], "for=203.0.113.9;proto=http");
        assert_eq!(out["x-forwarded-host"], "real.local");
    }

    #[test]
    fn forwarded_value_brackets_ipv6() {
        let v6: IpAddr = "2001:db8::1".parse().unwrap();
        assert_eq!(
            forwarded_value(v6, "http"),
            "for=\"[2001:db8::1]\";proto=http"
        );
        let v4: IpAddr = "203.0.113.9".parse().unwrap();
        assert_eq!(forwarded_value(v4, "https"), "for=203.0.113.9;proto=https");
    }

    #[test]
    fn upstream_url_joining() {
        assert_eq!(
            join_upstream("http://127.0.0.1:9000/", "/a/b", "x=1"),
            "http://127.0.0.1:9000/a/b?x=1"
        );
        assert_eq!(
            join_upstream("https://up.example.com", "/", ""),
            "https://up.example.com/"
        );
    }
}
