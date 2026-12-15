//! 引导/守护进程：拉起并监管另外四个进程（sqlite → engine → panel → static）。
//!
//! 职责边界：
//! - 只做「进程编排 + 健康探测 + 重启退避 + 信号转发」，不承载任何业务逻辑；
//! - 启动顺序有依赖：sqlite 必须先就绪（其他进程启动时要连它的 RPC），
//!   engine/panel/static 之间无强依赖，依次拉起只为日志可读；
//! - 子进程崩溃按指数退避重启（1s → 2s → … → 30s），稳定运行 30s 后重置退避；
//! - 收到 SIGTERM/SIGINT 时先发 SIGTERM 给子进程，5 秒未退出再 SIGKILL。

use rp_core::config::Config;
use rp_core::rpc::RpcClient;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

#[derive(Clone, Debug)]
enum Probe {
    UnixSocket,
    Tcp(String),
}

#[derive(Clone, Debug)]
struct Spec {
    name: &'static str,
    bin: &'static str,
    probe: Probe,
}

struct Managed {
    spec: Spec,
    child: Option<Child>,
    restarts: u32,
    restart_at: Instant,
    last_start: Instant,
}

fn main() {
    let cfg = Config::load();
    let filter = format!("rp_bootstrap={},info", cfg.log_level);
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(filter))
        .with_target(false)
        .init();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");

    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("run");
    let res = match cmd {
        "run" | "start" => rt.block_on(run(cfg)),
        "status" => rt.block_on(status(cfg)),
        "stop" => rt.block_on(stop(cfg)),
        "version" | "--version" | "-V" => {
            println!("rp-bootstrap {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "help" | "--help" | "-h" => {
            println!("用法：rp-bootstrap [run|status|stop|version]");
            Ok(())
        }
        other => Err(format!("未知子命令：{other}")),
    };
    if let Err(e) = res {
        eprintln!("[rp-bootstrap] {e}");
        std::process::exit(1);
    }
}

fn specs(cfg: &Config) -> Vec<Spec> {
    vec![
        Spec { name: "sqlite", bin: "rp-sqlite", probe: Probe::UnixSocket },
        Spec { name: "engine", bin: "rp-engine", probe: Probe::Tcp(cfg.engine.admin_listen.clone()) },
        Spec { name: "panel", bin: "rp-panel", probe: Probe::Tcp(cfg.panel.listen.clone()) },
        Spec { name: "static", bin: "rp-static", probe: Probe::Tcp(cfg.static_service.listen.clone()) },
    ]
}

fn resolve_bin(bin: &str) -> Result<PathBuf, String> {
    if let Ok(dir) = std::env::var("RP_BIN_DIR") {
        let p = Path::new(&dir).join(bin);
        if p.is_file() {
            return Ok(p);
        }
    }
    let exe = std::env::current_exe().map_err(|e| format!("无法定位自身路径：{e}"))?;
    let dir = exe.parent().ok_or("无法定位可执行目录")?;
    let p = dir.join(bin);
    if p.is_file() {
        return Ok(p);
    }
    // 开发态：cargo run 下二进制在 target/debug/
    let alt = dir.join(format!("{bin}.exe"));
    if alt.is_file() {
        return Ok(alt);
    }
    Err(format!("找不到子进程可执行文件 {bin}（查找目录 {}，可用 RP_BIN_DIR 覆盖）", dir.display()))
}

fn probe_addr(addr: &str) -> String {
    // 0.0.0.0:8080 / [::]:8080 → 127.0.0.1:8080
    if let Some(rest) = addr.strip_prefix("0.0.0.0:") {
        return format!("127.0.0.1:{rest}");
    }
    if let Some(rest) = addr.strip_prefix("[::]:") {
        return format!("127.0.0.1:{rest}");
    }
    if addr.starts_with(':') {
        return format!("127.0.0.1{addr}");
    }
    addr.to_string()
}

async fn wait_ready(spec: &Spec, cfg: &Config, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if Instant::now() >= deadline {
            return false;
        }
        let ok = match &spec.probe {
            Probe::UnixSocket => match RpcClient::connect(&cfg.sock_path("sqlite")).await {
                Ok(c) => c.call_ok("health", serde_json::Value::Null).await.is_ok(),
                Err(_) => false,
            },
            Probe::Tcp(addr) => TcpStream::connect(probe_addr(addr)).await.is_ok(),
        };
        if ok {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn spawn_child(spec: &Spec, bin: &Path) -> Result<Child, String> {
    Command::new(bin)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(false)
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", spec.name))
}

async fn run(cfg: Config) -> Result<(), String> {
    std::fs::create_dir_all(&cfg.data_dir).map_err(|e| format!("创建数据目录失败：{e}"))?;
    std::fs::create_dir_all(&cfg.run_dir).map_err(|e| format!("创建运行目录失败：{e}"))?;
    let _ = std::fs::write(cfg.pid_path("bootstrap"), std::process::id().to_string());

    let specs = specs(&cfg);
    let mut bins = Vec::new();
    for s in &specs {
        bins.push(resolve_bin(s.bin)?);
    }

    tracing::info!(
        "启动 {} 个进程：{}",
        specs.len(),
        specs.iter().map(|s| s.name).collect::<Vec<_>>().join(" → ")
    );

    let now = Instant::now();
    let mut procs: Vec<Managed> = specs
        .iter()
        .zip(bins.iter())
        .map(|(spec, _)| Managed {
            spec: spec.clone(),
            child: None,
            restarts: 0,
            restart_at: now,
            last_start: now,
        })
        .collect();

    // 首次按顺序拉起并等待就绪
    for i in 0..procs.len() {
        let bin = bins[i].clone();
        let spec = procs[i].spec.clone();
        match spawn_child(&spec, &bin).await {
            Ok(child) => {
                procs[i].child = Some(child);
                procs[i].last_start = Instant::now();
                let ready = wait_ready(&spec, &cfg, Duration::from_secs(15)).await;
                if ready {
                    tracing::info!("{} 已就绪", spec.name);
                } else {
                    tracing::warn!("{} 在 15 秒内未通过健康探测，继续启动后续进程", spec.name);
                }
            }
            Err(e) => {
                tracing::error!("{e}");
                procs[i].restart_at = Instant::now() + Duration::from_secs(2);
            }
        }
    }

    let mut shutting_down = false;
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("收到中断信号");
                shutting_down = true;
            }
            _ = shutdown_signal() => {
                tracing::info!("收到终止信号");
                shutting_down = true;
            }
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
        if shutting_down {
            break;
        }
        // 监管循环
        for i in 0..procs.len() {
            let exited = match procs[i].child.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => Some(format!("{status}")),
                    Ok(None) => None,
                    Err(e) => Some(format!("等待状态失败：{e}")),
                },
                None => Some("未运行".into()),
            };
            if let Some(reason) = exited {
                if procs[i].child.is_some() {
                    let stable = procs[i].last_start.elapsed() >= Duration::from_secs(30);
                    procs[i].restarts = if stable { 1 } else { procs[i].restarts + 1 };
                    let backoff = 1u64 << (procs[i].restarts.saturating_sub(1).min(5));
                    let backoff = backoff.min(30);
                    procs[i].restart_at = Instant::now() + Duration::from_secs(backoff);
                    tracing::warn!(
                        "{} 已退出（{reason}），{} 秒后重启（第 {} 次）",
                        procs[i].spec.name,
                        backoff,
                        procs[i].restarts
                    );
                    procs[i].child = None;
                }
                if Instant::now() >= procs[i].restart_at {
                    let bin = bins[i].clone();
                    let spec = procs[i].spec.clone();
                    match spawn_child(&spec, &bin).await {
                        Ok(child) => {
                            procs[i].child = Some(child);
                            procs[i].last_start = Instant::now();
                            let ready = wait_ready(&spec, &cfg, Duration::from_secs(5)).await;
                            if ready {
                                tracing::info!("{} 已重启并就绪", spec.name);
                            } else {
                                tracing::warn!("{} 重启后 5 秒内未就绪", spec.name);
                            }
                        }
                        Err(e) => {
                            tracing::error!("{e}");
                            procs[i].restart_at = Instant::now() + Duration::from_secs(2);
                        }
                    }
                }
            }
        }
    }

    // 优雅关闭：SIGTERM → 等 5 秒 → SIGKILL
    for p in &mut procs {
        if let Some(child) = p.child.as_mut() {
            if let Some(pid) = child.id() {
                #[cfg(unix)]
                unsafe {
                    libc::kill(pid as i32, libc::SIGTERM);
                }
                let _ = pid;
            }
        }
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut alive = false;
        for p in &mut procs {
            if let Some(child) = p.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(_)) => p.child = None,
                    _ => alive = true,
                }
            }
        }
        if !alive || Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for p in &mut procs {
        if let Some(child) = p.child.as_mut() {
            let _ = child.start_kill();
        }
    }
    for s in &specs {
        let _ = std::fs::remove_file(cfg.pid_path(s.name));
    }
    let _ = std::fs::remove_file(cfg.pid_path("bootstrap"));
    tracing::info!("已全部退出");
    Ok(())
}

async fn status(cfg: Config) -> Result<(), String> {
    let specs = specs(&cfg);
    println!("{:<10} {:<10} {:<20} {}", "进程", "PID", "探测目标", "状态");
    for s in &specs {
        let pid = std::fs::read_to_string(cfg.pid_path(s.name))
            .ok()
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .unwrap_or_else(|| "-".into());
        let alive = if pid != "-" {
            Path::new(&format!("/proc/{pid}")).exists()
        } else {
            false
        };
        let target = match &s.probe {
            Probe::UnixSocket => cfg.sock_path("sqlite").display().to_string(),
            Probe::Tcp(a) => a.clone(),
        };
        let healthy = if alive {
            wait_ready(s, &cfg, Duration::from_millis(500)).await
        } else {
            false
        };
        println!(
            "{:<10} {:<10} {:<20} {}",
            s.name,
            pid,
            target,
            if healthy { "运行中" } else if alive { "存活但未就绪" } else { "未运行" }
        );
    }
    Ok(())
}

async fn stop(cfg: Config) -> Result<(), String> {
    for s in specs(&cfg) {
        if let Ok(text) = std::fs::read_to_string(cfg.pid_path(s.name)) {
            if let Ok(pid) = text.trim().parse::<i32>() {
                #[cfg(unix)]
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
                println!("已向 {}（{pid}）发送 SIGTERM", s.name);
            }
        }
    }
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
