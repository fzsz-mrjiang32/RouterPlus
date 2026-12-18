use crate::error::AppError;
use crate::models::{Rule, RuleInput};

/// 保存期校验（C3.3）：非法配置在这里拒绝，返回字段级错误码。
///
/// 运行期只做「已校验过的输入」的编译，不再静默丢弃规则——
/// `RuleSet::compile` 里仍保留 `filter_map` 只是为防御历史数据，
/// 新写入的数据必须过这一关。
pub fn validate(input: &RuleInput) -> Result<(), AppError> {
    if Action::parse(&input.action).is_none() {
        return Err(AppError::invalid(
            "action",
            "invalid_action",
            format!(
                "未知动作 `{}`：只支持 block / redirect / mock / proxy",
                input.action
            ),
        ));
    }
    let method = input.match_method.trim();
    if !(method.is_empty() || method == "*" || is_http_method(method)) {
        return Err(AppError::invalid(
            "matchMethod",
            "invalid_method",
            format!("`{method}` 不是合法的请求方法：用 *、GET、POST 这类纯字母 token"),
        ));
    }
    let path = input.match_path.trim();
    if !(path.is_empty() || path == "*" || path.starts_with('/')) {
        return Err(AppError::invalid(
            "matchPath",
            "invalid_path",
            "匹配路径必须是 `/` 开头的绝对路径，或空/`*` 表示任意路径",
        ));
    }
    if !(0..=599).contains(&input.status) {
        return Err(AppError::invalid(
            "status",
            "invalid_status",
            "状态码必须在 0–599 之间（0 = 使用动作默认值）",
        ));
    }
    if !(0..=1_000_000).contains(&input.priority) {
        return Err(AppError::invalid(
            "priority",
            "invalid_priority",
            "优先级必须在 0–1000000 之间",
        ));
    }
    let target = input.target.trim();
    match input.action.as_str() {
        "redirect" if !(target.is_empty() || is_url(target) || target.starts_with('/')) => {
            Err(AppError::invalid(
                "target",
                "invalid_target",
                "跳转地址必须是 `/` 开头的站内路径或 http(s):// URL",
            ))
        }
        "proxy" if !(target.is_empty() || is_url(target)) => Err(AppError::invalid(
            "target",
            "invalid_target",
            "上游地址必须是 http(s):// URL；留空表示沿用站点上游",
        )),
        "mock"
            if looks_like_json(target)
                && serde_json::from_str::<serde_json::Value>(target).is_err() =>
        {
            Err(AppError::invalid(
                "target",
                "invalid_json",
                "mock 响应体看起来是 JSON，但解析失败：请检查引号 / 逗号 / 括号",
            ))
        }
        "mock" if !(input.status == 0 || (200..=599).contains(&input.status)) => {
            Err(AppError::invalid(
                "status",
                "invalid_status",
                "mock 的状态码必须在 200–599 之间",
            ))
        }
        _ => Ok(()),
    }
}

/// 只对「看起来是 JSON」的 mock 体做校验：纯文本/HTML 不强制 JSON。
fn looks_like_json(target: &str) -> bool {
    target.starts_with('{') || target.starts_with('[')
}

fn is_http_method(method: &str) -> bool {
    method.len() <= 10 && method.chars().all(|c| c.is_ascii_alphabetic())
}

fn is_url(target: &str) -> bool {
    let Some((scheme, rest)) = target.split_once("://") else {
        return false;
    };
    matches!(scheme, "http" | "https") && !rest.trim_matches('/').is_empty()
}

/// 规则动作。语义与旧实现一致，但只有四种：其余能力（改写步骤链等）不在此列。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Block,
    Redirect,
    Mock,
    Proxy,
}

impl Action {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "block" => Some(Action::Block),
            "redirect" => Some(Action::Redirect),
            "mock" => Some(Action::Mock),
            "proxy" => Some(Action::Proxy),
            _ => None,
        }
    }
}

/// 编译后的规则：热路径只做字符串前缀比较，不碰数据库。
#[derive(Clone, Debug)]
pub struct CompiledRule {
    pub id: i64,
    pub site_id: Option<i64>,
    pub name: String,
    pub priority: i64,
    /// `*` 或空 = 任意方法
    pub match_method: String,
    /// 空或 `*` = 任意路径；否则是路径前缀
    pub match_path: String,
    pub action: Action,
    pub target: String,
    pub status: u16,
}

/// 不可变规则快照：改动时整体替换（`ArcSwap`），读路径无锁。
#[derive(Clone, Debug, Default)]
pub struct RuleSet {
    rules: Vec<CompiledRule>,
}

impl RuleSet {
    pub fn compile(rules: &[Rule]) -> Self {
        let mut out: Vec<CompiledRule> = rules
            .iter()
            .filter(|r| r.enabled)
            .filter_map(|r| {
                let action = Action::parse(&r.action)?;
                Some(CompiledRule {
                    id: r.id,
                    site_id: r.site_id,
                    name: r.name.clone(),
                    priority: r.priority,
                    match_method: r.match_method.trim().to_string(),
                    match_path: r.match_path.trim().to_string(),
                    action,
                    target: r.target.clone(),
                    status: r.status.clamp(0, 999) as u16,
                })
            })
            .collect();
        // 全序且可解释（C3.1）：priority 升序 → 路径更具体（前缀更长）优先 → id 稳定序。
        // 其他因素（站点、方法）只参与过滤，不参与排序。
        out.sort_by(|a, b| {
            a.priority
                .cmp(&b.priority)
                .then(b.match_path.len().cmp(&a.match_path.len()))
                .then(a.id.cmp(&b.id))
        });
        Self { rules: out }
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// 找第一条命中的规则：站点范围（规则 site_id 为空表示全局）+ 方法 + 路径前缀。
    pub fn find(&self, site_id: Option<i64>, method: &str, path: &str) -> Option<&CompiledRule> {
        self.rules.iter().find(|r| {
            let site_ok = r.site_id.is_none() || r.site_id == site_id;
            let method_ok = r.match_method.is_empty()
                || r.match_method == "*"
                || r.match_method.eq_ignore_ascii_case(method);
            let path_ok =
                r.match_path.is_empty() || r.match_path == "*" || path.starts_with(&r.match_path);
            site_ok && method_ok && path_ok
        })
    }

    /// 带解释的匹配（C3.4）：按全序逐条评估，记录每条为什么没命中。
    /// 返回第一条命中的规则 + 完整 trace；`executed` 由调用方在真正执行动作后标记。
    pub fn trace(
        &self,
        site_id: Option<i64>,
        method: &str,
        path: &str,
    ) -> (Option<&CompiledRule>, Vec<TraceStep>) {
        let mut steps = Vec::new();
        for r in &self.rules {
            let started = std::time::Instant::now();
            let skip = if !(r.site_id.is_none() || r.site_id == site_id) {
                Some("site")
            } else if !(r.match_method.is_empty()
                || r.match_method == "*"
                || r.match_method.eq_ignore_ascii_case(method))
            {
                Some("method")
            } else if !(r.match_path.is_empty()
                || r.match_path == "*"
                || path.starts_with(&r.match_path))
            {
                Some("path")
            } else {
                None
            };
            steps.push(TraceStep {
                rule_id: r.id,
                matched: skip.is_none(),
                skipped_reason: skip.unwrap_or("").to_string(),
                executed: false,
                duration_us: started.elapsed().as_micros() as u64,
            });
            if skip.is_none() {
                return (Some(r), steps);
            }
        }
        (None, steps)
    }
}

/// 规则匹配链的一步（写进证据层，供「为什么没命中」使用）。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceStep {
    pub rule_id: i64,
    pub matched: bool,
    /// 空 = 命中；否则是 site / method / path
    pub skipped_reason: String,
    pub executed: bool,
    pub duration_us: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(
        id: i64,
        site: Option<i64>,
        method: &str,
        path: &str,
        action: &str,
        priority: i64,
    ) -> Rule {
        Rule {
            id,
            site_id: site,
            name: format!("r{id}"),
            enabled: true,
            priority,
            match_method: method.into(),
            match_path: path.into(),
            action: action.into(),
            target: String::new(),
            status: 0,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn longest_prefix_wins() {
        let set = RuleSet::compile(&[
            rule(1, None, "*", "/api", "block", 1),
            rule(2, None, "*", "/api/admin", "mock", 1),
        ]);
        let hit = set.find(Some(1), "GET", "/api/admin/users").unwrap();
        assert_eq!(hit.id, 2);
        let hit = set.find(Some(1), "GET", "/api/other").unwrap();
        assert_eq!(hit.id, 1);
    }

    #[test]
    fn method_and_site_scope() {
        let set = RuleSet::compile(&[
            rule(1, Some(10), "POST", "/login", "block", 1),
            rule(2, None, "*", "/login", "mock", 50),
        ]);
        // 站点 10 的 POST /login 命中更具体的规则 1（同前缀按 priority）
        assert_eq!(set.find(Some(10), "POST", "/login").unwrap().id, 1);
        // 站点 20 不匹配站点 10 的规则，落到全局规则 2
        assert_eq!(set.find(Some(20), "POST", "/login").unwrap().id, 2);
        // GET 不匹配 POST 规则
        assert_eq!(set.find(Some(10), "GET", "/login").unwrap().id, 2);
    }

    #[test]
    fn disabled_or_invalid_rules_are_skipped() {
        let mut r = rule(1, None, "*", "/x", "nope", 1);
        r.enabled = true;
        let set = RuleSet::compile(&[r]);
        assert!(set.is_empty());

        let mut r2 = rule(2, None, "*", "/y", "block", 1);
        r2.enabled = false;
        assert!(RuleSet::compile(&[r2]).is_empty());
    }

    #[test]
    fn empty_path_matches_everything() {
        let set = RuleSet::compile(&[rule(1, None, "*", "", "block", 1)]);
        assert!(set.find(None, "GET", "/anything").is_some());
    }

    /// 契约 C3.1 的 golden case：三个因素互相冲突时，顺序必须固定。
    #[test]
    fn golden_priority_then_specificity_then_id() {
        // 更长的前缀 + 更大的 priority 数值：priority 先决，短前缀（10）胜出
        let set = RuleSet::compile(&[
            rule(1, None, "*", "/api/admin", "block", 200),
            rule(2, None, "*", "/api", "mock", 10),
        ]);
        assert_eq!(
            set.find(None, "GET", "/api/admin/users").unwrap().id,
            2,
            "priority 升序是第一排序键，不能被路径长度覆盖"
        );

        // priority 相同 → 更具体（更长）前缀优先
        let set = RuleSet::compile(&[
            rule(1, None, "*", "/api", "block", 10),
            rule(2, None, "*", "/api/admin", "mock", 10),
        ]);
        assert_eq!(set.find(None, "GET", "/api/admin").unwrap().id, 2);

        // priority 与具体度都相同 → id 升序，结果稳定
        let set = RuleSet::compile(&[
            rule(9, None, "*", "", "block", 5),
            rule(3, None, "*", "", "mock", 5),
        ]);
        assert_eq!(set.find(None, "GET", "/any").unwrap().id, 3);
    }

    fn input(action: &str, path: &str, target: &str, status: i64) -> RuleInput {
        RuleInput {
            site_id: None,
            name: "r".into(),
            enabled: true,
            priority: 100,
            match_method: "*".into(),
            match_path: path.into(),
            action: action.into(),
            target: target.into(),
            status,
        }
    }

    #[test]
    fn validate_rejects_config_that_would_be_silently_ignored() {
        // 未知动作以前会在 compile 时被 filter_map 丢掉（静默失效）
        let err = validate(&input("rewrite", "/x", "", 0)).unwrap_err();
        assert_eq!(
            err.to_string(),
            "未知动作 `rewrite`：只支持 block / redirect / mock / proxy"
        );

        // proxy 指到非 http 目标时，运行期 `_ => {}` 会当没配过
        assert!(validate(&input("proxy", "/x", "ftp://example.com", 0)).is_err());
        assert!(validate(&input("proxy", "/x", "https://up.internal:8080", 0)).is_ok());
        assert!(validate(&input("proxy", "/x", "", 0)).is_ok());

        // 路径必须是绝对路径
        assert!(validate(&input("block", "api/x", "", 0)).is_err());
        assert!(validate(&input("block", "", "", 0)).is_ok());

        // 状态码越界
        assert!(validate(&input("mock", "/x", "{}", 700)).is_err());
        assert!(validate(&input("mock", "/x", "{}", 201)).is_ok());
    }
}
