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
    validate_conditions(&input.conditions)?;
    crate::rewrite::validate(&input.rewrite, input.match_path.trim())
        .map_err(|e| AppError::invalid("rewrite", "invalid_rewrite", e))?;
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

/// 条件必须是 [{kind,value}]，kind 限定 ip/path/ua/query/country/asn/bot_score。
fn validate_conditions(raw: &str) -> Result<(), AppError> {
    #[derive(serde::Deserialize)]
    struct Wire {
        kind: String,
        value: String,
    }
    let list: Vec<Wire> = serde_json::from_str(raw).map_err(|e| {
        AppError::invalid(
            "conditions",
            "invalid_conditions",
            format!("条件必须是 JSON 数组：[{{kind,value}}]（{e}）"),
        )
    })?;
    if list.len() > 20 {
        return Err(AppError::invalid(
            "conditions",
            "invalid_conditions",
            "一条规则最多 20 个条件",
        ));
    }
    for item in list {
        let value = item.value.trim();
        if value.is_empty() {
            return Err(AppError::invalid(
                "conditions",
                "invalid_conditions",
                "条件值不能为空",
            ));
        }
        match item.kind.as_str() {
            "ip" => {
                if crate::bans::parse_net(value).is_none() {
                    return Err(AppError::invalid(
                        "conditions",
                        "invalid_conditions",
                        format!("`{value}` 不是合法的 IP 或 CIDR"),
                    ));
                }
            }
            "country" => {
                if !is_country_code(value) {
                    return Err(AppError::invalid(
                        "conditions",
                        "invalid_conditions",
                        format!("`{value}` 不是 ISO-3166 alpha-2 国家码（两位字母，例如 CN）"),
                    ));
                }
            }
            "asn" => {
                if parse_asn(value).is_none() {
                    return Err(AppError::invalid(
                        "conditions",
                        "invalid_conditions",
                        format!("`{value}` 不是合法的 ASN（写数字或 AS123）"),
                    ));
                }
            }
            "bot_score" => match value.parse::<i32>() {
                Ok(n) if (0..=100).contains(&n) => {}
                _ => {
                    return Err(AppError::invalid(
                        "conditions",
                        "invalid_conditions",
                        format!("`{value}` 不是 0–100 的整数（命中条件：评分 ≥ 该值）"),
                    ))
                }
            },
            "path" | "ua" | "query" => {}
            other => {
                return Err(AppError::invalid(
                    "conditions",
                    "invalid_conditions",
                    format!(
                        "未知条件类型 `{other}`：只支持 ip / path / ua / query / country / asn / bot_score"
                    ),
                ))
            }
        }
    }
    Ok(())
}

fn is_country_code(value: &str) -> bool {
    value.len() == 2 && value.chars().all(|c| c.is_ascii_alphabetic())
}

/// `123` 或 `AS123` → 123；其余返回 None。
fn parse_asn(value: &str) -> Option<i64> {
    let digits = value
        .strip_prefix("AS")
        .or_else(|| value.strip_prefix("as"))
        .unwrap_or(value);
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    digits.parse::<i64>().ok().filter(|n| *n > 0)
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
    /// 额外条件（AND）：ip / path / ua / query
    pub conditions: Vec<Condition>,
    /// 改写步骤链（ADR 0006）：按数组顺序执行，只对 proxy 生效
    pub rewrite: Vec<crate::rewrite::Step>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConditionKind {
    Ip,
    Path,
    Ua,
    Query,
    /// ISO-3166 alpha-2；unknown 不命中（放行）
    Country,
    /// 自治系统号；unknown（0）不命中（放行）
    Asn,
    /// 爬虫评分阈值：请求评分 ≥ 阈值才命中
    BotScore,
}

#[derive(Clone, Debug)]
pub struct Condition {
    pub kind: ConditionKind,
    pub value: String,
    pub net: Option<ipnet::IpNet>,
    /// country/asn/bot_score 预解析出来的比较值
    pub number: Option<i64>,
}

impl Condition {
    /// 条件不满足时给一句人话解释（进 rule trace 的 note）：
    /// 未知地理一律写明「unknown 放行」，避免「没拦住」看起来像 bug。
    fn explain(&self, meta: &RequestMeta<'_>) -> Option<String> {
        if self.matches(meta) {
            return None;
        }
        Some(match self.kind {
            ConditionKind::Ip => format!("ip {} 不在 {} 内", meta.ip, self.value),
            ConditionKind::Path => format!("path 不含 `{}`", self.value),
            ConditionKind::Ua => format!("ua 不含 `{}`", self.value),
            ConditionKind::Query => format!("query 不含 `{}`", self.value),
            ConditionKind::Country => {
                if meta.country.is_empty() {
                    format!("country unknown（放行），条件要求 {}", self.value)
                } else {
                    format!("country {} ≠ {}", meta.country, self.value)
                }
            }
            ConditionKind::Asn => {
                if meta.asn == 0 {
                    format!("asn unknown（放行），条件要求 {}", self.value)
                } else {
                    format!("asn {} ≠ {}", meta.asn, self.number.unwrap_or(0))
                }
            }
            ConditionKind::BotScore => format!(
                "bot_score {} < 阈值 {}",
                meta.bot_score,
                self.number.unwrap_or(0)
            ),
        })
    }

    fn matches(&self, meta: &RequestMeta<'_>) -> bool {
        match self.kind {
            ConditionKind::Ip => self.net.map(|net| net.contains(&meta.ip)).unwrap_or(false),
            ConditionKind::Path => meta.path.contains(self.value.as_str()),
            ConditionKind::Ua => meta
                .ua
                .to_ascii_lowercase()
                .contains(&self.value.to_ascii_lowercase()),
            ConditionKind::Query => meta
                .query
                .to_ascii_lowercase()
                .contains(&self.value.to_ascii_lowercase()),
            // 地理条件：unknown 一律不命中，避免「查不到」变成「被拦」
            ConditionKind::Country => {
                !meta.country.is_empty() && meta.country.eq_ignore_ascii_case(&self.value)
            }
            ConditionKind::Asn => meta.asn != 0 && self.number == Some(meta.asn),
            ConditionKind::BotScore => self
                .number
                .map(|n| (meta.bot_score as i64) >= n)
                .unwrap_or(false),
        }
    }
}

/// 条件求值需要的请求事实（不含 body）。
#[derive(Clone, Copy, Debug)]
pub struct RequestMeta<'a> {
    pub ip: std::net::IpAddr,
    pub path: &'a str,
    pub query: &'a str,
    pub ua: &'a str,
    /// ISO-3166 alpha-2；空 = unknown
    pub country: &'a str,
    /// 自治系统号；0 = unknown
    pub asn: i64,
    /// 爬虫评分 0–100
    pub bot_score: i32,
}

fn parse_conditions(raw: &str) -> Vec<Condition> {
    #[derive(serde::Deserialize)]
    struct Wire {
        kind: String,
        value: String,
    }
    let Ok(list) = serde_json::from_str::<Vec<Wire>>(raw) else {
        return Vec::new();
    };
    list.into_iter()
        .filter_map(|w| {
            let value = w.value.trim().to_string();
            if value.is_empty() {
                return None;
            }
            let kind = match w.kind.as_str() {
                "ip" => ConditionKind::Ip,
                "path" => ConditionKind::Path,
                "ua" => ConditionKind::Ua,
                "query" => ConditionKind::Query,
                "country" => ConditionKind::Country,
                "asn" => ConditionKind::Asn,
                "bot_score" => ConditionKind::BotScore,
                _ => return None,
            };
            let net = crate::bans::parse_net(&value);
            let number = match kind {
                ConditionKind::Asn => parse_asn(&value),
                ConditionKind::BotScore => value.parse::<i64>().ok(),
                _ => None,
            };
            // 预解析不出来的数值条件直接丢掉：保存期已经拦过，这里只是防御历史数据。
            if matches!(kind, ConditionKind::Asn | ConditionKind::BotScore) && number.is_none() {
                return None;
            }
            Some(Condition {
                kind,
                value,
                net,
                number,
            })
        })
        .collect()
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
                    conditions: parse_conditions(&r.conditions),
                    rewrite: crate::rewrite::parse(&r.rewrite, r.match_path.trim()),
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

    /// 带额外条件与请求事实的匹配：条件不满足就继续找下一条。
    pub fn find_with(
        &self,
        site_id: Option<i64>,
        method: &str,
        meta: &RequestMeta<'_>,
    ) -> Option<&CompiledRule> {
        self.rules.iter().find(|r| {
            let site_ok = r.site_id.is_none() || r.site_id == site_id;
            let method_ok = r.match_method.is_empty()
                || r.match_method == "*"
                || r.match_method.eq_ignore_ascii_case(method);
            let path_ok = r.match_path.is_empty()
                || r.match_path == "*"
                || meta.path.starts_with(&r.match_path);
            site_ok && method_ok && path_ok && r.conditions.iter().all(|c| c.matches(meta))
        })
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
        let meta = RequestMeta {
            ip: std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED),
            path,
            query: "",
            ua: "",
            country: "",
            asn: 0,
            bot_score: 0,
        };
        self.trace_with(site_id, method, &meta, true)
    }

    /// 带请求事实与条件的 trace；`ignore_conditions` 仅供旧单测使用。
    pub fn trace_with(
        &self,
        site_id: Option<i64>,
        method: &str,
        meta: &RequestMeta<'_>,
        ignore_conditions: bool,
    ) -> (Option<&CompiledRule>, Vec<TraceStep>) {
        let path = meta.path;
        let mut steps = Vec::new();
        for r in &self.rules {
            let started = std::time::Instant::now();
            let skip = if !(r.site_id.is_none() || r.site_id == site_id) {
                Some(("site", String::new()))
            } else if !(r.match_method.is_empty()
                || r.match_method == "*"
                || r.match_method.eq_ignore_ascii_case(method))
            {
                Some(("method", String::new()))
            } else if !(r.match_path.is_empty()
                || r.match_path == "*"
                || path.starts_with(&r.match_path))
            {
                Some(("path", String::new()))
            } else if !ignore_conditions {
                // 条件不满足：记下第一条不满足的条件与实际值（#19 要求 trace 能说明阈值与得分）
                r.conditions
                    .iter()
                    .find_map(|c| c.explain(meta))
                    .map(|note| ("condition", note))
            } else {
                None
            };
            let (reason, note) = match skip {
                Some((reason, note)) => (reason, note),
                None => ("", String::new()),
            };
            let elapsed = started.elapsed();
            steps.push(TraceStep {
                rule_id: r.id,
                matched: reason.is_empty(),
                skipped_reason: reason.to_string(),
                note,
                executed: false,
                duration_us: elapsed.as_micros() as u64,
                duration_ns: elapsed.as_nanos() as u64,
                rewrite: Vec::new(),
            });
            if reason.is_empty() {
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
    /// 空 = 命中；否则是 site / method / path / condition
    pub skipped_reason: String,
    /// 条件不满足时的人话解释（含实际值与阈值；unknown 会写明「放行」）
    #[serde(default)]
    pub note: String,
    pub executed: bool,
    /// 微秒（向下取整；亚微秒的步骤看 duration_ns）
    pub duration_us: u64,
    /// 纳秒：真实精度，避免所有步骤都显示 0 µs（#24）
    #[serde(default)]
    pub duration_ns: u64,
    /// 命中规则的改写步骤结果（ADR 0006）：应用 / 跳过 + 原因
    #[serde(default)]
    pub rewrite: Vec<String>,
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
            conditions: "[]".into(),
            rewrite: "[]".into(),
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
            conditions: "[]".into(),
            rewrite: "[]".into(),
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

    fn cond_rule(id: i64, conditions: &str) -> Rule {
        let mut r = rule(id, None, "*", "", "block", 10);
        r.conditions = conditions.into();
        r
    }

    fn meta<'a>(country: &'a str, asn: i64, bot_score: i32) -> RequestMeta<'a> {
        RequestMeta {
            ip: "203.0.113.9".parse().unwrap(),
            path: "/",
            query: "",
            ua: "curl/8",
            country,
            asn,
            bot_score,
        }
    }

    #[test]
    fn geo_conditions_never_match_unknown() {
        let set = RuleSet::compile(&[
            cond_rule(1, r#"[{"kind":"country","value":"CN"}]"#),
            cond_rule(2, r#"[{"kind":"asn","value":"AS13335"}]"#),
        ]);
        let unknown = meta("", 0, 10);
        assert!(
            set.find_with(None, "GET", &unknown).is_none(),
            "unknown 必须放行"
        );
        let known = meta("CN", 13335, 10);
        assert_eq!(set.find_with(None, "GET", &known).unwrap().id, 1);
    }

    #[test]
    fn bot_score_condition_is_a_threshold() {
        let set = RuleSet::compile(&[cond_rule(1, r#"[{"kind":"bot_score","value":"70"}]"#)]);
        assert!(set.find_with(None, "GET", &meta("CN", 1, 69)).is_none());
        assert!(set.find_with(None, "GET", &meta("CN", 1, 70)).is_some());
        assert!(set.find_with(None, "GET", &meta("CN", 1, 95)).is_some());
    }

    #[test]
    fn geo_and_score_values_are_validated_at_save() {
        let mut ok = input("block", "/x", "", 0);
        ok.conditions = r#"[{"kind":"country","value":"cn"},{"kind":"asn","value":"AS1"},{"kind":"bot_score","value":"80"}]"#.into();
        if let Err(e) = validate(&ok) {
            panic!("validate 失败：{e}");
        }

        for bad in [
            r#"[{"kind":"country","value":"CHN"}]"#,
            r#"[{"kind":"asn","value":"ASX"}]"#,
            r#"[{"kind":"bot_score","value":"101"}]"#,
            r#"[{"kind":"planet","value":"mars"}]"#,
        ] {
            let mut input = input("block", "/x", "", 0);
            input.conditions = bad.into();
            assert!(validate(&input).is_err(), "{bad} 应在保存期被拒绝");
        }
    }
}
