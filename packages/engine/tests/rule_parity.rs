//! 规则匹配语义对照测试（Rust vs TypeScript）。
//!
//! 夹具由 `scripts/gen-rule-parity.mjs` 生成：TS 实现（线上行为基准）跑一遍
//! 316 条规则 × 572 条请求，把「命中了哪些规则、最终动作是什么」固化成 JSON。
//! 这里逐条比对 Rust 编译后规则集的结果——**任何一条不一致都视为回归**。
//!
//! 这类测试是渐进式迁移的安全网：Rust 侧可以换数据结构、换索引，但不能换语义。

use rpplus_engine::rules::{CompiledRuleSet, MatchOutcome, Rule};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
struct Fixture {
    rules: Vec<Rule>,
    cases: Vec<Case>,
}

#[derive(Debug, Deserialize)]
struct Case {
    method: String,
    path: String,
    expect: Expect,
}

#[derive(Debug, Deserialize)]
struct Expect {
    matched: Vec<String>,
    decision: String,
    #[serde(rename = "mockStatus")]
    mock_status: Option<u16>,
}

fn decision_of(out: &MatchOutcome) -> &'static str {
    // 对齐 Picker 与 TS 的优先级：drop > redirect > deny > mock。
    if out.drop {
        "drop"
    } else if out.redirect.is_some() {
        "redirect"
    } else if out.deny {
        "deny"
    } else if out.mock.is_some() {
        "mock"
    } else {
        "pass"
    }
}

#[test]
fn rust_matches_typescript_semantics() {
    let raw = include_str!("fixtures/rule_parity.json");
    let fixture: Fixture = serde_json::from_str(raw).expect("夹具解析失败");
    assert!(!fixture.rules.is_empty(), "夹具规则为空");
    assert!(fixture.cases.len() > 100, "夹具用例过少，覆盖不足");

    let set = CompiledRuleSet::compile(fixture.rules.clone());
    let mut out = MatchOutcome::default();
    let mut failures: Vec<String> = Vec::new();

    for case in &fixture.cases {
        set.evaluate(&case.method, &case.path, &mut out);
        let matched: Vec<&str> = out.matched.iter().map(|s| s.as_ref()).collect();
        let expected: Vec<&str> = case.expect.matched.iter().map(String::as_str).collect();
        let decision = decision_of(&out);
        let mock_status = out.mock.as_ref().map(|(s, _)| *s);

        if matched != expected
            || decision != case.expect.decision
            || mock_status != case.expect.mock_status
        {
            failures.push(format!(
                "method={} path={:?}\n  TS : matched={:?} decision={} mock={:?}\n  RS : matched={:?} decision={} mock={:?}",
                case.method, case.path, expected, case.expect.decision, case.expect.mock_status,
                matched, decision, mock_status
            ));
            if failures.len() >= 12 {
                break;
            }
        }
    }

    assert!(
        failures.is_empty(),
        "Rust 与 TS 规则语义不一致（{} 条，展示前 12 条）:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn indexed_and_linear_agree_on_fixture() {
    // 索引优化不能改变结果：同一夹具上，索引路径与全量扫描必须逐条一致。
    let raw = include_str!("fixtures/rule_parity.json");
    let fixture: Fixture = serde_json::from_str(raw).expect("夹具解析失败");
    let set = CompiledRuleSet::compile(fixture.rules.clone());

    let mut a = MatchOutcome::default();
    let mut b = MatchOutcome::default();
    for case in &fixture.cases {
        set.evaluate(&case.method, &case.path, &mut a);
        set.evaluate_linear(&case.method, &case.path, &mut b);
        assert_eq!(a.matched, b.matched, "matched 不一致: {} {:?}", case.method, case.path);
        assert_eq!(a.drop, b.drop);
        assert_eq!(a.deny, b.deny);
        assert_eq!(a.mock, b.mock);
        assert_eq!(a.redirect, b.redirect);
    }
}
