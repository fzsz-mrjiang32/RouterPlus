use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;

use crate::error::{AppError, AppResult};
use crate::models::{Readiness, ReadinessItem, ReadinessSample, Site, SiteInput};
use crate::state::AppState;
use crate::store;

/// 系统控制台作为只读的“兜底站点”排在列表首位：id=0、不可编辑、不可删除。
fn console_site(path: &str) -> Site {
    Site {
        id: 0,
        name: "系统控制台".into(),
        enabled: true,
        listen_port: None,
        server_names: Vec::new(),
        upstream_scheme: "internal".into(),
        upstream_host: "内置服务".into(),
        upstream_port: 0,
        upstream_path: path.to_string(),
        cache_enabled: false,
        cache_ttl: 0,
        created_at: 0,
        updated_at: 0,
        system: true,
    }
}

#[utoipa::path(operation_id = "list_sites", get, path = "/api/sites", tag = "sites", responses((status = 200, body = Vec<Site>)))]
pub async fn list(State(st): State<Arc<AppState>>) -> AppResult<Json<Vec<Site>>> {
    let path = st.console_path.load().as_str().to_string();
    let mut sites = store::list_sites(&st.db).await?;
    sites.insert(0, console_site(&path));
    Ok(Json(sites))
}

#[utoipa::path(operation_id = "get_site", get, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), responses((status = 200, body = Site)))]
pub async fn get_one(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<Site>> {
    if id == 0 {
        return Ok(Json(console_site(st.console_path.load().as_str())));
    }
    store::get_site(&st.db, id)
        .await?
        .map(Json)
        .ok_or_else(|| crate::error::AppError::NotFound(format!("站点 {id} 不存在")))
}

#[utoipa::path(operation_id = "create_site", post, path = "/api/sites", tag = "sites", request_body = SiteInput, responses((status = 201, body = Site), (status = 409, description = "Host 已被别的站点占用")))]
pub async fn create(
    State(st): State<Arc<AppState>>,
    Json(input): Json<SiteInput>,
) -> AppResult<(StatusCode, Json<Site>)> {
    ensure_no_host_conflict(&st, &input.server_names, None).await?;
    let site = store::create_site(&st.db, &input).await?;
    st.reload_sites().await?;
    Ok((StatusCode::CREATED, Json(site)))
}

#[utoipa::path(operation_id = "update_site", put, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), request_body = SiteInput, responses((status = 200, body = Site), (status = 409, description = "Host 已被别的站点占用")))]
pub async fn update(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
    Json(input): Json<SiteInput>,
) -> AppResult<Json<Site>> {
    if id == 0 {
        return Err(AppError::Conflict(
            "系统控制台是内置站点，请在「设置 → 控制台路径」修改".into(),
        ));
    }
    ensure_no_host_conflict(&st, &input.server_names, Some(id)).await?;
    let site = store::update_site(&st.db, id, &input).await?;
    st.reload_sites().await?;
    Ok(Json(site))
}

/// Host 冲突校验（T04）：同一个 Host 被两个站点声明时，后建的那个会静默接管流量
/// （快照按 id DESC 匹配第一个）。保存期直接 409，并指名占用者。
///
/// 判定用全量站点表（含停用的）——停用只是不接流量，Host 还占着。
async fn ensure_no_host_conflict(
    st: &Arc<AppState>,
    server_names: &[String],
    except_id: Option<i64>,
) -> AppResult<()> {
    if server_names.iter().all(|n| n.trim().is_empty()) {
        return Ok(());
    }
    let all = store::list_sites(&st.db).await?;
    let table = crate::state::SiteTable::compile_all(&all);
    if let Some((id, name)) = table.conflicts(server_names, except_id).first() {
        // 找出真正撞上的那个 Host，好在错误文案里指名道姓
        let host = server_names
            .iter()
            .map(|n| crate::state::normalize_host(n))
            .find(|want| {
                all.iter()
                    .find(|s| s.id == *id)
                    .is_some_and(|owner| {
                        owner
                            .server_names
                            .iter()
                            .any(|x| &crate::state::normalize_host(x) == want)
                    })
            })
            .unwrap_or_default();
        return Err(AppError::host_conflict(
            "serverNames",
            "site",
            *id,
            name,
            format!("Host `{host}` 已被站点 {name}（#{id}）占用，换一个 Host 或先改那个站点"),
        ));
    }
    Ok(())
}

#[utoipa::path(operation_id = "delete_site", delete, path = "/api/sites/{id}", tag = "sites", params(("id" = i64, Path, description = "站点 ID")), responses((status = 204)))]
pub async fn delete(State(st): State<Arc<AppState>>, Path(id): Path<i64>) -> AppResult<StatusCode> {
    if id == 0 {
        return Err(AppError::Conflict("系统控制台不可删除".into()));
    }
    store::delete_site(&st.db, id).await?;
    st.reload_sites().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// 站点就绪度（T04）：把「配置是否自洽」与「最近有没有请求」一次性给出，
/// 建站向导第 4 步、站点概览、首屏待办条三处共用同一份判定。
///
/// 注意措辞：0 请求只能说明「最近没有访问记录」，不能写成「站点不通」。
#[utoipa::path(operation_id = "site_readiness", get, path = "/api/sites/{id}/readiness", tag = "sites",
    params(("id" = i64, Path, description = "站点 ID")),
    responses((status = 200, body = Readiness), (status = 404, description = "站点不存在")))]
pub async fn readiness(
    State(st): State<Arc<AppState>>,
    Path(id): Path<i64>,
) -> AppResult<Json<Readiness>> {
    // id <= 0 不是站点（0 是内置控制台 / 全局作用域），一律 404
    if id <= 0 {
        return Err(AppError::NotFound(format!("站点 {id} 不存在")));
    }
    let site = store::get_site(&st.db, id)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("站点 {id} 不存在")))?;

    let mut items: Vec<ReadinessItem> = Vec::new();

    // 1) Host 是否被别的站点占用 / 被页面接手
    let all = store::list_sites(&st.db).await?;
    let table = crate::state::SiteTable::compile_all(&all);
    let conflicts = table.conflicts(&site.server_names, Some(site.id));
    let pages = store::list_pages(&st.db).await?;
    let page_hosts: Vec<String> = pages
        .iter()
        .filter(|p| p.enabled)
        .map(|p| crate::state::normalize_host(&p.domain))
        .collect();
    let page_stealing: Vec<String> = site
        .server_names
        .iter()
        .map(|n| crate::state::normalize_host(n))
        .filter(|n| page_hosts.iter().any(|d| d == n))
        .collect();
    items.push(if site.server_names.is_empty() {
        ReadinessItem {
            key: "host_unique".into(),
            status: "warn".into(),
            message: "这个站点没有填 Host：它会是兜底站点，接住所有没被别的站点认领的请求".into(),
        }
    } else if let Some((cid, cname)) = conflicts.first() {
        ReadinessItem {
            key: "host_unique".into(),
            status: "fail".into(),
            message: format!("已被站点 {cname}（#{cid}）占用，这个站点的部分 Host 不会生效"),
        }
    } else if !page_stealing.is_empty() {
        ReadinessItem {
            key: "host_unique".into(),
            status: "warn".into(),
            message: format!(
                "域名 {} 由页面应答，站点的这部分 Host 不会回源",
                page_stealing.join("、")
            ),
        }
    } else {
        ReadinessItem {
            key: "host_unique".into(),
            status: "ok".into(),
            message: format!("{} 个 Host 没有冲突", site.server_names.len()),
        }
    });

    // 2) 上游是否自洽（与 validate_site 同一套规则）
    let upstream = store::upstream_problem(&site);
    items.push(ReadinessItem {
        key: "upstream_valid".into(),
        status: match &upstream {
            None => "ok",
            Some(_) if site.upstream_host.trim().is_empty() => "warn",
            Some(_) => "fail",
        }
        .into(),
        message: match &upstream {
            None => format!(
                "上游 {}://{}:{}{}",
                site.upstream_scheme, site.upstream_host, site.upstream_port, site.upstream_path
            ),
            Some(msg) => msg.clone(),
        },
    });

    // 3) 有没有能用的证书（通配符与具体域名互认，只看域名匹配）
    let certs = store::list_certs(&st.db).await?;
    let mut matched: Vec<String> = Vec::new();
    let mut soonest: Option<i64> = None;
    for cert in &certs {
        let mut names = vec![cert.domain.clone()];
        names.extend(cert.alt_names.iter().cloned());
        if let Some(hit) = site
            .server_names
            .iter()
            .find(|h| crate::tls::matches(h, &names))
        {
            matched.push(hit.clone());
            if let Some(exp) = cert.expires_at {
                soonest = Some(soonest.map_or(exp, |cur: i64| cur.min(exp)));
            }
        }
    }
    items.push(if site.server_names.is_empty() {
        ReadinessItem {
            key: "cert_present".into(),
            status: "warn".into(),
            message: "没有 Host，无法判断要用哪张证书".into(),
        }
    } else if matched.is_empty() {
        ReadinessItem {
            key: "cert_present".into(),
            status: "warn".into(),
            message: "还没有覆盖这些 Host 的证书，HTTPS 握手会失败".into(),
        }
    } else {
        let tail = match soonest {
            Some(exp) if exp <= store::now() => "（已经过期）".to_string(),
            Some(exp) => format!("，最早一张 {} 天后过期", (exp - store::now()).max(0) / 86400),
            None => String::new(),
        };
        ReadinessItem {
            key: "cert_present".into(),
            status: if soonest.is_some_and(|exp| exp <= store::now()) {
                "fail"
            } else {
                "ok"
            }
            .into(),
            message: format!("已覆盖 {}", matched.join("、")) + &tail,
        }
    });

    // 4) TLS 监听是否开着（证书签了但没监听等于用不上）
    items.push(if st.cfg.tls_listen.trim().is_empty() {
        ReadinessItem {
            key: "tls_listen".into(),
            status: "warn".into(),
            message:
                "rp.toml 里的 tls_listen 是空的：这台机器没有监听 TLS 端口，证书签了也用不上"
                    .into(),
        }
    } else {
        ReadinessItem {
            key: "tls_listen".into(),
            status: "ok".into(),
            message: format!("TLS 监听 {}", st.cfg.tls_listen),
        }
    });

    // 5) 绑到这些 Host 的页面是否真的可服务（目录存在且含 index.html）
    let mut ready_pages = 0usize;
    let mut bound_pages = 0usize;
    let mut pages_scan = pages.clone();
    for page in &mut pages_scan {
        let hit = page.enabled
            && site
                .server_names
                .iter()
                .any(|h| crate::state::normalize_host(h) == crate::state::normalize_host(&page.domain));
        if !hit {
            continue;
        }
        bound_pages += 1;
        crate::admin::pages::mark_ready(&st, page);
        if page.ready {
            ready_pages += 1;
        }
    }
    items.push(if bound_pages == 0 {
        ReadinessItem {
            key: "page_ready".into(),
            status: "ok".into(),
            message: "没有页面接手这个站点的域名，请求走上游".into(),
        }
    } else if ready_pages == bound_pages {
        ReadinessItem {
            key: "page_ready".into(),
            status: "ok".into(),
            message: format!("{ready_pages} 个页面目录可用"),
        }
    } else {
        ReadinessItem {
            key: "page_ready".into(),
            status: "warn".into(),
            message: format!(
                "{bound_pages} 个页面里有 {} 个目录缺 index.html（或目录不存在），这些域名会 404",
                bound_pages - ready_pages
            ),
        }
    });

    // 6) 站点是否启用
    items.push(if site.enabled {
        ReadinessItem {
            key: "enabled".into(),
            status: "ok".into(),
            message: "站点已启用".into(),
        }
    } else {
        ReadinessItem {
            key: "enabled".into(),
            status: "warn".into(),
            message: "站点已停用：请求会得到 404".into(),
        }
    });

    let since = store::now() - 86400;
    let (last_request_at, requests_24h, status_5xx) =
        store::site_readiness_sample(&st.db, site.id, since).await?;
    Ok(Json(Readiness {
        items,
        sample: ReadinessSample {
            last_request_at,
            requests_24h,
            status_5xx,
        },
    }))
}
