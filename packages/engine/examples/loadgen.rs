//! 极简压测客户端：固定并发 + keep-alive，测「完整响应」（含读完 body）的延迟分布。
//!
//! 用法：
//!   cargo run --release --example loadgen -- <url> [并发] [秒数] [预热秒数] [Host头]
//!
//! 为什么不用 ab/wrk：需要和目标同机、同一套直方图口径，且容器里没有这些工具。
//! 注意：客户端与目标争抢同一台机器的 CPU，绝对 RPS 偏悲观，**横向对比**才有意义。

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rpplus_engine::stats::Histogram;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let mut args = std::env::args().skip(1);
    let url: String = args
        .next()
        .unwrap_or_else(|| "http://127.0.0.1:18081/".into());
    let concurrency: usize = args.next().and_then(|v| v.parse().ok()).unwrap_or(32);
    let seconds: u64 = args.next().and_then(|v| v.parse().ok()).unwrap_or(5);
    let warmup: u64 = args.next().and_then(|v| v.parse().ok()).unwrap_or(1);
    let host: Option<String> = args.next();

    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    let client: Client<HttpConnector, Full<Bytes>> =
        Client::builder(TokioExecutor::new()).build(connector);

    let ok = Arc::new(AtomicU64::new(0));
    let err = Arc::new(AtomicU64::new(0));
    let hist = Arc::new(Histogram::default());
    let stop = Arc::new(AtomicU64::new(0)); // 0=运行中，1=停止

    // 预热：先把连接池建起来，避免把建连算进延迟
    if warmup > 0 {
        let _ = one(&client, &url, host.as_deref()).await;
        tokio::time::sleep(Duration::from_millis(warmup * 1000)).await;
    }

    let started = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);
    for _ in 0..concurrency {
        let client = client.clone();
        let url = url.clone();
        let host = host.clone();
        let ok = ok.clone();
        let err = err.clone();
        let hist = hist.clone();
        let stop = stop.clone();
        handles.push(tokio::spawn(async move {
            while stop.load(Ordering::Relaxed) == 0 {
                let t0 = Instant::now();
                match one(&client, &url, host.as_deref()).await {
                    Ok(()) => {
                        hist.record(t0.elapsed().as_micros() as u64);
                        ok.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(_) => {
                        err.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }));
    }

    tokio::time::sleep(Duration::from_secs(seconds)).await;
    stop.store(1, Ordering::Relaxed);
    for h in handles {
        let _ = h.await;
    }
    let elapsed = started.elapsed().as_secs_f64();

    let n = ok.load(Ordering::Relaxed);
    let e = err.load(Ordering::Relaxed);
    let (p50, p95, p99) = hist.quantiles();
    println!(
        "target={url} concurrency={concurrency} duration={elapsed:.2}s ok={n} err={e} rps={:.0} p50={p50}us p95={p95}us p99={p99}us",
        n as f64 / elapsed
    );
}

async fn one(
    client: &Client<HttpConnector, Full<Bytes>>,
    url: &str,
    host: Option<&str>,
) -> Result<(), ()> {
    let mut b = Request::builder().method("GET").uri(url);
    if let Some(h) = host {
        b = b.header("host", h);
    }
    let req = b.body(Full::new(Bytes::new())).map_err(|_| ())?;
    let resp = client.request(req).await.map_err(|_| ())?;
    let status = resp.status();
    // 读完 body 才算一次请求完成（延迟口径与 engine 统计一致）
    let _ = resp.into_body().collect().await.map_err(|_| ())?;
    // 非 2xx 一律算失败：否则 500 快速失败会被误记为高吞吐
    if status.is_success() { Ok(()) } else { Err(()) }
}
