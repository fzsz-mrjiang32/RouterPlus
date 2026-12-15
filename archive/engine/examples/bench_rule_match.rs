//! 规则匹配基准：量化「预编译 + 首段索引 + 前后缀预筛」相对「线性扫描」的收益。
//!
//! 运行：`cargo run --release --example bench_rule_match`（或仓库根 `pnpm bench:engine`）
//!
//! 方法论：
//! - 每个规模先热身 20 轮，再取 7 轮中位数，减少调度抖动；
//! - 同一份规则、同一批请求分别跑「索引」与「线性」，差值就是数据结构带来的收益；
//! - 两种规则分布：
//!   `path-scoped` = 绝大多数规则带具体路径（真实配置的常态，索引最有效）
//!   `glob-heavy`  = 三分之一是全局/中缀通配（WAF 风格，索引帮不上，靠预筛和短路）
//! - 只测纯匹配（不含转发），避免网络把差异吃掉。

use rpplus_engine::rules::{CompiledRuleSet, MatchOutcome, Rule, RuleAction};
use std::hint::black_box;
use std::time::Instant;

const ROUNDS: usize = 7;
const WARMUP: usize = 20;
const BATCH: usize = 200;

#[derive(Clone, Copy)]
enum Distribution {
    /// 真实配置：少量全局规则 + 大量路径规则
    PathScoped,
    /// WAF 风格：大量全局/中缀通配规则
    GlobHeavy,
}

impl Distribution {
    fn label(self) -> &'static str {
        match self {
            Distribution::PathScoped => "path-scoped（真实配置）",
            Distribution::GlobHeavy => "glob-heavy（WAF 风格）",
        }
    }
}

/// 造一批规则：精确、前缀、通配、方法限定混合。
fn build_rules(n: usize, dist: Distribution) -> Vec<Rule> {
    let segs = ["api", "v1", "v2", "users", "admin", "static", "assets", "health", "order", "pay"];
    let mut rules = Vec::with_capacity(n);
    for i in 0..n {
        let a = segs[i % segs.len()];
        let b = segs[(i * 7 + 3) % segs.len()];
        // glob-heavy 下每 3 条就有 1 条全局规则；path-scoped 下 20 条里 1 条
        let global_every = match dist {
            Distribution::PathScoped => 20,
            Distribution::GlobHeavy => 3,
        };
        let (path, method) = if i % global_every == 0 {
            ("*".to_string(), "*".to_string())
        } else {
            match i % 5 {
                0 => (format!("/{a}/{b}"), "*".to_string()),
                1 => (format!("/{a}/*"), "GET".to_string()),
                2 => (format!("*/{b}"), "POST".to_string()),
                3 => (format!("/{a}/{b}/{i}"), "GET,POST".to_string()),
                _ => (format!("/{a}/*.{b}"), "*".to_string()),
            }
        };
        rules.push(Rule {
            id: format!("r{i:04}"),
            match_method: method,
            match_path: path,
            action: RuleAction::Pass,
            enabled: true,
            rewrite_req_headers: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_steps: None,
        });
    }
    rules
}

/// 贴近真实流量的请求分布：多数落在具体段，少数是长尾/根路径。
fn sample_paths() -> Vec<(&'static str, &'static str)> {
    vec![
        ("GET", "/api/users"),
        ("GET", "/api/v1/users/42"),
        ("POST", "/api/order"),
        ("GET", "/static/app.js"),
        ("GET", "/assets/main.css"),
        ("GET", "/health"),
        ("GET", "/"),
        ("GET", "/api/v2/pay/12345"),
        ("DELETE", "/api/users/7"),
        ("GET", "/very/long/tail/path/that/does/not/match/anything"),
    ]
}

fn time_rounds(mut f: impl FnMut()) -> f64 {
    for _ in 0..WARMUP {
        f();
    }
    let mut samples = Vec::with_capacity(ROUNDS);
    for _ in 0..ROUNDS {
        let t = Instant::now();
        f();
        samples.push(t.elapsed().as_secs_f64());
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    samples[ROUNDS / 2]
}

fn main() {
    let paths = sample_paths();
    let total = (paths.len() * BATCH) as f64;
    println!("规则匹配基准：每轮 {total} 次请求，取 {ROUNDS} 轮中位数\n");

    let mut out = MatchOutcome::default();
    for dist in [Distribution::PathScoped, Distribution::GlobHeavy] {
        println!("== {} ==", dist.label());
        println!(
            "{:>6}  {:>12}  {:>12}  {:>8}  {:>12}",
            "规则数", "索引 ns/req", "线性 ns/req", "加速比", "索引 req/s"
        );
        for n in [10usize, 100, 1000, 5000] {
            let set = CompiledRuleSet::compile(build_rules(n, dist));

            let indexed = time_rounds(|| {
                for _ in 0..BATCH {
                    for (m, p) in &paths {
                        set.evaluate(black_box(m), black_box(p), &mut out);
                    }
                }
            });
            let linear = time_rounds(|| {
                for _ in 0..BATCH {
                    for (m, p) in &paths {
                        set.evaluate_linear(black_box(m), black_box(p), &mut out);
                    }
                }
            });

            let per_req = |secs: f64| secs / total;
            let idx_ns = per_req(indexed) * 1e9;
            let lin_ns = per_req(linear) * 1e9;
            println!(
                "{:>6}  {:>12.0}  {:>12.0}  {:>7.1}x  {:>12.0}",
                n,
                idx_ns,
                lin_ns,
                lin_ns / idx_ns,
                1.0 / per_req(indexed)
            );
        }
        println!();
    }
}
