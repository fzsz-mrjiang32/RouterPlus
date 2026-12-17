//! 进程自身资源快照（CPU 使用率、常驻内存）。只读 /proc，不引依赖。

use std::sync::Mutex;
use std::time::Instant;

static LAST: Mutex<Option<(Instant, u64)>> = Mutex::new(None);

fn ticks() -> u64 {
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    // 第 14/15 个字段是 utime/stime（clock ticks，通常 100/s）；comm 里可能有空格，从右往左数
    let after = match stat.rfind(')') {
        Some(i) => &stat[i + 2..],
        None => return 0,
    };
    let fields: Vec<&str> = after.split_whitespace().collect();
    let utime: u64 = fields.get(11).and_then(|v| v.parse().ok()).unwrap_or(0);
    let stime: u64 = fields.get(12).and_then(|v| v.parse().ok()).unwrap_or(0);
    utime + stime
}

fn rss_bytes() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            if let Some(kb) = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
            {
                return kb * 1024;
            }
        }
    }
    0
}

/// 返回 (CPU 百分比, 常驻内存字节)。CPU 是「上次调用以来」的平均值。
pub fn snapshot() -> (f64, u64) {
    let now = Instant::now();
    let t = ticks();
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let cpu = match *last {
        Some((prev_at, prev_t)) => {
            let dt = now.duration_since(prev_at).as_secs_f64();
            let dt_ticks = (t.saturating_sub(prev_t)) as f64;
            if dt > 0.0 {
                (dt_ticks / 100.0 / dt) * 100.0
            } else {
                0.0
            }
        }
        None => 0.0,
    };
    *last = Some((now, t));
    (cpu.max(0.0), rss_bytes())
}
