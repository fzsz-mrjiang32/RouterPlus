//! SQLite 服务进程：唯一持有数据库写入权的进程。
//!
//! 为什么单独成一个进程：
//! - 多进程共享 SQLite 文件时，`SQLITE_BUSY` 与 WAL checkpoint 竞争会让写路径不可控；
//! - 把写入收敛到单一 actor（单连接、单线程串行），其他进程只走 Unix socket RPC，
//!   失败模式从「偶发锁超时」变成「RPC 失败」，可观测、可重试；
//! - 封禁变更通过订阅通道推给 engine，读路径（数据面）永远不碰数据库。

use rp_sqlite::{db, service};

use rp_core::config::Config;
use rp_core::rpc::{RpcEvent, RpcRequest, RpcResponse};
use serde_json::Value;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{broadcast, mpsc, oneshot};

struct Job {
    method: String,
    params: Value,
    reply: oneshot::Sender<Result<Value, String>>,
}

fn main() {
    let cfg = Config::load();
    let filter = format!("rp_sqlite={},info", cfg.log_level);
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
        .with_target(false)
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");
    if let Err(e) = rt.block_on(run(cfg)) {
        eprintln!("[rp-sqlite] 启动失败：{e}");
        std::process::exit(1);
    }
}

async fn run(cfg: Config) -> Result<(), String> {
    let db_path = cfg.db_path();
    let conn = db::open(&db_path)?;
    let init_note = service::init(&conn, &cfg);
    tracing::info!("数据库就绪：{}（{}）", db_path.display(), init_note);

    let (ev_tx, _) = broadcast::channel::<RpcEvent>(256);
    let (job_tx, mut job_rx) = mpsc::unbounded_channel::<Job>();

    // 单 actor 串行执行所有 SQL：SQLite 单写者，不需要锁
    let actor_cfg = cfg.clone();
    let actor_ev = ev_tx.clone();
    tokio::spawn(async move {
        let conn = conn;
        while let Some(job) = job_rx.recv().await {
            let res = service::handle(&conn, &actor_cfg, &actor_ev, &job.method, &job.params);
            let _ = job.reply.send(res);
        }
    });

    // 过期封禁清扫：内核态集合的移除由 engine 在收到 ban.changed 后按差集完成
    {
        let tx = job_tx.clone();
        let interval = cfg.sqlite.sweep_interval_secs.max(1);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(interval));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let (reply, rx) = oneshot::channel();
                if tx.send(Job { method: "ban.sweep".into(), params: Value::Null, reply }).is_err() {
                    break;
                }
                if let Ok(Ok(v)) = rx.await {
                    let removed = v.get("removed").and_then(|x| x.as_i64()).unwrap_or(0);
                    if removed > 0 {
                        tracing::info!("清理过期封禁 {removed} 条");
                    }
                }
            }
        });
    }

    // 过期会话清理：每 10 分钟
    {
        let tx = job_tx.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(600));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let (reply, _rx) = oneshot::channel();
                let _ = tx.send(Job { method: "session.cleanup".into(), params: Value::Null, reply });
            }
        });
    }

    let sock = cfg.sock_path("sqlite");
    if let Some(parent) = sock.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建运行目录失败：{e}"))?;
    }
    if sock.exists() {
        let _ = std::fs::remove_file(&sock);
    }
    let listener = UnixListener::bind(&sock).map_err(|e| format!("绑定 {} 失败：{e}", sock.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o600));
    }
    if let Some(pid_path) = cfg.pid_path("sqlite").to_str() {
        let _ = std::fs::write(pid_path, std::process::id().to_string());
    }
    tracing::info!("RPC 监听：{}", sock.display());

    let job_tx = Arc::new(job_tx);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => {
                        let tx = job_tx.clone();
                        let ev = ev_tx.clone();
                        tokio::spawn(async move {
                            if let Err(e) = handle_conn(stream, tx, ev).await {
                                tracing::debug!("连接结束：{e}");
                            }
                        });
                    }
                    Err(e) => tracing::warn!("accept 失败：{e}"),
                }
            }
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("收到中断信号，退出");
                break;
            }
            _ = shutdown_signal() => {
                tracing::info!("收到终止信号，退出");
                break;
            }
        }
    }
    let _ = std::fs::remove_file(&sock);
    let _ = std::fs::remove_file(cfg.pid_path("sqlite"));
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut s) = signal(SignalKind::terminate()) {
            s.recv().await;
            return;
        }
    }
    std::future::pending::<()>().await
}

async fn handle_conn(
    stream: UnixStream,
    job_tx: Arc<mpsc::UnboundedSender<Job>>,
    ev_tx: broadcast::Sender<RpcEvent>,
) -> Result<(), String> {
    let (rd, mut wr) = stream.into_split();
    let mut reader = BufReader::new(rd);
    let mut buf = String::new();
    loop {
        buf.clear();
        let n = reader.read_line(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(());
        }
        let req: RpcRequest = match serde_json::from_str(&buf) {
            Ok(r) => r,
            Err(e) => {
                let resp = RpcResponse::err(0, format!("请求解析失败：{e}"));
                let _ = wr.write_all(resp.to_line().as_bytes()).await;
                continue;
            }
        };
        if req.method == "subscribe" {
            // 订阅连接：只推事件，不再读请求
            let mut rx = ev_tx.subscribe();
            loop {
                match rx.recv().await {
                    Ok(ev) => {
                        if wr.write_all(ev.to_line().as_bytes()).await.is_err() {
                            return Ok(());
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!("订阅者落后 {n} 条事件，补发全量变更通知");
                        let ev = RpcEvent {
                            event: "ban.changed".into(),
                            payload: serde_json::json!({"reason": "lagged"}),
                        };
                        if wr.write_all(ev.to_line().as_bytes()).await.is_err() {
                            return Ok(());
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        if job_tx
            .send(Job { method: req.method.clone(), params: req.params.clone(), reply: reply_tx })
            .is_err()
        {
            let resp = RpcResponse::err(req.id, "sqlite 服务正在关闭");
            let _ = wr.write_all(resp.to_line().as_bytes()).await;
            return Ok(());
        }
        let resp = match reply_rx.await {
            Ok(Ok(result)) => RpcResponse::ok(req.id, result),
            Ok(Err(e)) => RpcResponse::err(req.id, e),
            Err(_) => RpcResponse::err(req.id, "内部错误：无响应"),
        };
        if wr.write_all(resp.to_line().as_bytes()).await.is_err() {
            return Ok(());
        }
    }
}
