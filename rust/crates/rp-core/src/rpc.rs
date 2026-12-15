//! 进程间 RPC：Unix socket 上的换行分隔 JSON。
//!
//! 协议刻意保持极简（无框架、无握手），因为：
//! - 控制面 QPS 极低（封禁变更、配置读写），性能不是瓶颈；
//! - 出问题时 `socat - UNIX-CONNECT:run/sqlite.sock` 就能手工排查；
//! - 五个进程由同一份代码启动，不存在跨语言兼容负担。
//!
//! 请求：`{"id":1,"method":"ban.add","params":{...}}`
//! 响应：`{"id":1,"ok":true,"result":{...}}` / `{"id":1,"ok":false,"error":"..."}`
//! 事件：`{"event":"ban.changed","payload":{...}}`（订阅连接上单向推送）

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot, Mutex};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RpcRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RpcResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(default)]
    pub result: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl RpcResponse {
    pub fn ok(id: u64, result: Value) -> Self {
        RpcResponse { id, ok: true, result, error: None }
    }
    pub fn err(id: u64, msg: impl Into<String>) -> Self {
        RpcResponse { id, ok: false, result: Value::Null, error: Some(msg.into()) }
    }
    pub fn to_line(&self) -> String {
        let mut s = serde_json::to_string(self).unwrap_or_else(|_| "{\"id\":0,\"ok\":false}".into());
        s.push('\n');
        s
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct RpcEvent {
    pub event: String,
    #[serde(default)]
    pub payload: Value,
}

impl RpcEvent {
    pub fn to_line(&self) -> String {
        let mut s = serde_json::to_string(self).unwrap_or_else(|_| "{\"event\":\"noop\"}".into());
        s.push('\n');
        s
    }
}

struct Outbound {
    id: u64,
    line: String,
    resp: oneshot::Sender<Result<Value, String>>,
}

#[derive(Clone)]
pub struct RpcClient {
    tx: mpsc::UnboundedSender<Outbound>,
    next_id: Arc<AtomicU64>,
}

impl RpcClient {
    pub async fn connect(path: &Path) -> Result<RpcClient, String> {
        let stream = UnixStream::connect(path)
            .await
            .map_err(|e| format!("连接 {} 失败：{e}", path.display()))?;
        let (rd, mut wr) = stream.into_split();
        let mut reader = BufReader::new(rd);
        let (tx, mut rx) = mpsc::unbounded_channel::<Outbound>();
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_bg = pending.clone();

        tokio::spawn(async move {
            let mut buf = String::new();
            loop {
                buf.clear();
                tokio::select! {
                    out = rx.recv() => {
                        let Some(o) = out else { break };
                        if wr.write_all(o.line.as_bytes()).await.is_err() {
                            let _ = o.resp.send(Err("RPC 写失败（连接已断开）".into()));
                            break;
                        }
                        let _ = wr.flush().await;
                        pending_bg.lock().await.insert(o.id, o.resp);
                    }
                    r = reader.read_line(&mut buf) => {
                        match r {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {
                                let Ok(v) = serde_json::from_str::<Value>(&buf) else { continue };
                                let Some(id) = v.get("id").and_then(|x| x.as_u64()) else { continue };
                                let parsed = serde_json::from_value::<RpcResponse>(v);
                                let res = match parsed {
                                    Ok(resp) if resp.ok => Ok(resp.result),
                                    Ok(resp) => Err(resp.error.unwrap_or_else(|| "未知错误".into())),
                                    Err(e) => Err(format!("响应解析失败：{e}")),
                                };
                                if let Some(waiter) = pending_bg.lock().await.remove(&id) {
                                    let _ = waiter.send(res);
                                }
                            }
                        }
                    }
                }
            }
            let mut p = pending_bg.lock().await;
            for (_, waiter) in p.drain() {
                let _ = waiter.send(Err("RPC 连接已断开".into()));
            }
        });

        Ok(RpcClient { tx, next_id: Arc::new(AtomicU64::new(0)) })
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let req = RpcRequest { id, method: method.to_string(), params };
        let mut line = serde_json::to_string(&req).map_err(|e| e.to_string())?;
        line.push('\n');
        let (resp_tx, resp_rx) = oneshot::channel();
        self.tx
            .send(Outbound { id, line, resp: resp_tx })
            .map_err(|_| "RPC 通道已关闭".to_string())?;
        match tokio::time::timeout(Duration::from_secs(15), resp_rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("RPC 连接已断开".into()),
            Err(_) => Err(format!("RPC 超时：{method}")),
        }
    }

    /// 便捷封装：失败时返回带方法名的错误
    pub async fn call_ok(&self, method: &str, params: Value) -> Result<Value, String> {
        self.call(method, params)
            .await
            .map_err(|e| format!("{method}: {e}"))
    }
}

/// 订阅服务端事件。返回的 receiver 关闭即代表连接断开。
pub async fn subscribe(path: &Path, filter: Value) -> Result<mpsc::UnboundedReceiver<RpcEvent>, String> {
    let stream = UnixStream::connect(path)
        .await
        .map_err(|e| format!("订阅 {} 失败：{e}", path.display()))?;
    let (rd, mut wr) = stream.into_split();
    let req = RpcRequest { id: 0, method: "subscribe".into(), params: filter };
    let mut line = serde_json::to_string(&req).map_err(|e| e.to_string())?;
    line.push('\n');
    wr.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("发送订阅请求失败：{e}"))?;

    let (tx, rx) = mpsc::unbounded_channel::<RpcEvent>();
    tokio::spawn(async move {
        let mut reader = BufReader::new(rd);
        let mut buf = String::new();
        loop {
            buf.clear();
            match reader.read_line(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let Ok(v) = serde_json::from_str::<Value>(&buf) else { continue };
                    if v.get("event").is_none() {
                        continue;
                    }
                    if let Ok(ev) = serde_json::from_value::<RpcEvent>(v) {
                        if tx.send(ev).is_err() {
                            break;
                        }
                    }
                }
            }
        }
    });
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn call_and_subscribe_roundtrip() {
        let dir = std::env::temp_dir().join(format!("rp-rpc-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sock = dir.join("t.sock");
        let _ = std::fs::remove_file(&sock);
        let listener = UnixListener::bind(&sock).unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { break };
                tokio::spawn(async move {
                    let (rd, mut wr) = stream.into_split();
                    let mut reader = BufReader::new(rd);
                    let mut buf = String::new();
                    loop {
                        buf.clear();
                        if reader.read_line(&mut buf).await.unwrap_or(0) == 0 {
                            break;
                        }
                        let Ok(req) = serde_json::from_str::<RpcRequest>(&buf) else { break };
                        if req.method == "subscribe" {
                            let ev = RpcEvent { event: "ban.changed".into(), payload: serde_json::json!({"v":1}) };
                            let _ = wr.write_all(ev.to_line().as_bytes()).await;
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            continue;
                        }
                        let resp = RpcResponse::ok(req.id, serde_json::json!({"echo": req.params}));
                        let _ = wr.write_all(resp.to_line().as_bytes()).await;
                    }
                });
            }
        });

        let client = RpcClient::connect(&sock).await.unwrap();
        let out = client.call("ping", serde_json::json!({"x": 1})).await.unwrap();
        assert_eq!(out["echo"]["x"], 1);

        let mut sub = subscribe(&sock, serde_json::json!({})).await.unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(2), sub.recv()).await.unwrap().unwrap();
        assert_eq!(ev.event, "ban.changed");
        assert_eq!(ev.payload["v"], 1);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
