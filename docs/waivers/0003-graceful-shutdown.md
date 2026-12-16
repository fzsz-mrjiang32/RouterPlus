---
id: 0003
violates: C4.6
expires: 2027-03-31
owner: backend
---

# 没有 SIGTERM 排空，升级可能丢尾部观测

## 违反的条款

C4.6：进程退出必须先停止 accept、排空在途请求、flush 待写数据；不允许因升级/重启丢尾部观测，且 e2e 要有 `sigterm_drains` 断言。

## 现状（证据）

`backend/src/main.rs` 的 `run()` 把三个监听器 `tokio::spawn` 出去后 `await` 第一个就结束：

```rust
let http = (http, admin_task, tls_task).0;
http.await??;
```

- 没有信号处理：收到 SIGTERM 时进程直接被终止，在途请求被硬断。
- `traffic::spawn_writer` 通过 channel 批量落库，队列里的尾部事件随进程消失，且没有任何计数。
- 没有 `sigterm_drains` 断言。

## 为什么允许

- 正确的排空需要「广播关闭信号 + axum `with_graceful_shutdown` + 写队列 drain + 关闭超时」四件事一起改，并且要用真实二进制做 e2e（构造端口、发信号、读库），属于基础设施改造。
- 当前是开发期单实例部署，重启丢少量观测的代价可接受，但必须记账。

## 风险

- 每次升级/重启都可能丢最后一批流量记录（最长一个批量窗口），且用户无感知。
- 与 C4.5「任何丢弃都要计数」叠加后，指标口径会失真。

## 到期时间与补救计划

- 到期：**2027-03-31**。
- 计划：
  1. `tokio::signal::unix` 监听 SIGTERM/SIGINT → `watch` 广播；
  2. 三个监听器改用 `axum::serve(...).with_graceful_shutdown(...)`；
  3. `traffic` 写队列收到关闭信号后 drain 到空再退出，超时（如 5s）则强制退出并 `dropped_total += 剩余条数`；
  4. e2e：spawn 真实 `rp serve`、发请求、发 SIGTERM，断言库里有最后一条记录（`sigterm_drains`）。
- 关闭条件：`capabilities.yaml` 出现 `lifecycle.shutdown`（implemented + e2e `sigterm_drains`），本文件删除。
