use crate::models::Rule;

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
        // 更长的路径前缀优先；同长度按 priority 升序（数值小先执行），最后按 id 保证稳定。
        out.sort_by(|a, b| {
            b.match_path
                .len()
                .cmp(&a.match_path.len())
                .then(a.priority.cmp(&b.priority))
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
}
