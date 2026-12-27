//! rp-storm：DDoS 演练 / 压测工具（上线前自测 Under Attack，不用于攻击他人）。
//!
//! 用法：
//!   rp-storm --url http://127.0.0.1:8080/ --conns 200 --secs 20
//!
//! 每个连接按顺序不断发 GET（打满即洪泛），结束时输出：总请求、状态码分布、
//! RPS、延迟分位与错误数。用来验证：开 Under Attack 后挑战页 / 429 / 封禁
//! 是否按预期生效，而不是去验证自己能打多快。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use clap::Parser;

#[derive(Parser, Debug)]
#[command(name = "rp-storm", about = "RouterPlus++ DDoS 演练 / 压测工具")]
struct Args {
    /// 目标 URL（http://host:port/path）
    #[arg(long)]
    url: String,
    /// 并发连接数
    #[arg(long, default_value_t = 100)]
    conns: usize,
    /// 压测时长（秒）
    #[arg(long, default_value_t = 10)]
    secs: u64,
    /// 单请求超时（秒）
    #[arg(long, default_value_t = 5)]
    timeout: u64,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(args.timeout))
        .build()?;
    let url: reqwest::Url = args
        .url
        .parse()
        .map_err(|e| anyhow::anyhow!("URL 不合法：{e}"))?;

    println!("rp-storm：{} 个连接 × {}s → {}", args.conns, args.secs, url);

    let total = Arc::new(AtomicU64::new(0));
    let errors = Arc::new(AtomicU64::new(0));
    let status_counts: Arc<Mutex<std::collections::HashMap<u16, u64>>> =
        Arc::new(Mutex::new(Default::default()));
    let latencies: Arc<Mutex<Vec<u32>>> = Arc::new(Mutex::new(Vec::new()));
    let deadline = Instant::now() + Duration::from_secs(args.secs);

    let mut workers = Vec::with_capacity(args.conns);
    for _ in 0..args.conns {
        let client = client.clone();
        let url = url.clone();
        let total = total.clone();
        let errors = errors.clone();
        let status_counts = status_counts.clone();
        let latencies = latencies.clone();
        workers.push(tokio::spawn(async move {
            while Instant::now() < deadline {
                let started = Instant::now();
                match client.get(url.clone()).send().await {
                    Ok(rsp) => {
                        let code = rsp.status().as_u16();
                        *status_counts.lock().unwrap().entry(code).or_default() += 1;
                        latencies
                            .lock()
                            .unwrap()
                            .push(started.elapsed().as_millis() as u32);
                        total.fetch_add(1, Ordering::Relaxed);
                        // 响应体不读完就断：模拟最粗暴的洪泛形态
                    }
                    Err(_) => {
                        errors.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }));
    }

    for w in workers {
        let _ = w.await;
    }

    let n = total.load(Ordering::Relaxed);
    let secs = args.secs.max(1) as f64;
    let mut lats = latencies.lock().unwrap().clone();
    lats.sort_unstable();
    let pct = |p: f64| -> u32 {
        if lats.is_empty() {
            0
        } else {
            lats[((p * (lats.len() - 1) as f64) as usize).min(lats.len() - 1)]
        }
    };

    println!("────────────────────────────────");
    println!("总请求   : {n}");
    println!("错误     : {}", errors.load(Ordering::Relaxed));
    println!("RPS      : {:.0}", n as f64 / secs);
    if !lats.is_empty() {
        println!(
            "延迟 ms  : p50={} p95={} p99={} max={}",
            pct(0.5),
            pct(0.95),
            pct(0.99),
            lats[lats.len() - 1]
        );
    }
    println!("状态码   :");
    for (code, count) in status_counts.lock().unwrap().iter() {
        println!("  {code} : {count}");
    }
    println!("────────────────────────────────");
    println!("提示：挑战模式下应看到大量 503 + rp_challenge；限速模式下应看到 429。");
    Ok(())
}
