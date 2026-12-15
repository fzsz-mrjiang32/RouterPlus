//! 规则匹配引擎（数据面热路径）。
//!
//! 这是 RouterPlus 数据面里最值得独立重写的模块之一：每个请求都要跑一遍，
//! 规则数量随用户配置增长，是典型的「算法 + 内存布局」问题，而不是「换个语言」问题。
//!
//! 设计原则：**语义与 TS 实现对齐，性能靠数据结构**。TS 侧的
//! `packages/server/src/common/rule-match.ts` 是行为基准（含历史兼容口径），
//! 这里不做"更聪明的改写"，只做等价加速：
//!
//! 1. 不可变快照：规则集一次性编译成 `CompiledRuleSet`，用 `ArcSwap` 整体替换，
//!    读路径无锁、无写者阻塞，天然支持控制面热更新。
//! 2. 预编译：glob → regex 在加载时编译一次（TS 侧 v0.11.8 才修掉"每请求 new RegExp"）；
//!    精确/前缀模式直接走字符串比较，完全不进正则引擎。
//! 3. 首段索引：按路径首段分桶（`api/*`、`/api/*.js` → 桶 `api`），
//!    请求只评估同段规则 + 通配桶，规则数增长时不再线性拖慢热路径。
//! 4. 字面前后缀预筛：glob 在跑正则前先用 `starts_with`/`ends_with` 过一遍
//!    （`*.js` 先比后缀、`/api/*` 先比前缀）。正则是最贵的一步，能挡掉就挡掉。
//! 5. 热路径零分配：路径归一化用切片裁剪；命中缓冲在 `MatchOutcome` 里复用；
//!    命中 id 用 `Arc<str>` 引用计数共享，不复制字符串。
//!
//! 已知边界（与 TS 的差异，均为边缘场景）：
//! - 精确/前缀比较用 ASCII 大小写不敏感；TS 的 `i` 正则是 Unicode 简单折叠。
//!   非 ASCII 路径（如带重音字母）的**大小写**差异可能判定不同，纯中文路径不受影响。
//! - 首段超过 64 字节或含非 ASCII 时退化为全量扫描（仍然正确，只是不走索引）。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use regex::Regex;

/// 规则（与 TS `Rule` 的可匹配字段对齐）。
///
/// 顺序即优先级：控制面按 `priority ASC, createdAt ASC` 排好序后整体下发，
/// 引擎不再排序（排序是控制面的事，数据面只消费快照）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rule {
    pub id: String,
    pub match_method: String,
    pub match_path: String,
    pub action: RuleAction,
    #[serde(default)]
    pub enabled: bool,
    /// 请求头改写配置（DB `rewriteReqHeaders` 的 JSON 文本）。
    /// v2.0.0-a7：动作之后、转发之前按优先级顺序依次应用；解析失败视为不改写。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewrite_req_headers: Option<String>,
    /// 线性改写步骤（DB `rewriteSteps` 的 JSON 数组文本）。
    /// v2.0.0-a7：请求阶段步骤（setHeader/removeHeader/regex/setVar/delay）；
    /// v2.0.0-a8：响应阶段步骤（`dir=res` 的头类步骤）；
    /// `script` 步不执行，含脚本步的规则由 server 侧守卫整体回退稳定内核。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewrite_steps: Option<String>,
    /// 响应头改写配置（DB `rewriteResHeaders` 的 JSON 文本）。v2.0.0-a8 起数据面执行。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewrite_res_headers: Option<String>,
    /// 请求体整体替换（DB `rewriteReqBody` 的原文）。v2.0.0-a8 起数据面执行：
    /// 命中规则中**最后一条**有值的生效（对齐 TS `[...rules].reverse().find(...)`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewrite_req_body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuleAction {
    Pass,
    Drop,
    Deny,
    Mock { status: u16, body: String },
    /// 302 等跳转：status 限 301/302/307/308，location 支持 {{var}} 模板。
    /// v2.0.0-a6：补齐 NestJS 侧 redirect 动作，不再静默降级为 pass。
    Redirect { status: u16, location: String },
}

impl Default for RuleAction {
    fn default() -> Self {
        RuleAction::Pass
    }
}

/// 一次请求的匹配结果（复用同一实例可避免热路径分配）。
#[derive(Debug, Default, Clone)]
pub struct MatchOutcome {
    /// 命中的规则 id（按优先级顺序，供统计/追踪）
    pub matched: Vec<Arc<str>>,
    /// 是否丢弃（对应 TS 的 drop）
    pub drop: bool,
    /// 是否拒绝（对应 TS 的 block → 403）
    pub deny: bool,
    /// Mock 响应（status, body）
    pub mock: Option<(u16, Arc<str>)>,
    /// Redirect 响应（status, location），优先级 drop > redirect > deny > mock（对齐 TS）
    pub redirect: Option<(u16, Arc<str>)>,
    /// 命中规则下标（升序 = 优先级顺序），供转发前应用改写链
    pub matched_idx: Vec<u32>,
    /// 内部命中缓冲：跨请求复用容量，稳态零分配
    scratch: Vec<(u32, Arc<str>)>,
}

impl MatchOutcome {
    pub fn clear(&mut self) {
        self.matched.clear();
        self.drop = false;
        self.deny = false;
        self.mock = None;
        self.redirect = None;
        self.matched_idx.clear();
    }
}

/// 方法集合：位掩码快路径 + 自定义方法回退，语义对齐 TS `parseMethods`。
#[derive(Debug, Clone, Default)]
struct MethodSpec {
    any: bool,
    mask: u8,
    custom: Vec<String>,
}

const M_GET: u8 = 1 << 0;
const M_POST: u8 = 1 << 1;
const M_PUT: u8 = 1 << 2;
const M_DELETE: u8 = 1 << 3;
const M_PATCH: u8 = 1 << 4;
const M_HEAD: u8 = 1 << 5;
const M_OPTIONS: u8 = 1 << 6;
const M_CONNECT: u8 = 1 << 7;

fn method_bit(method: &str) -> Option<u8> {
    // 大小写不敏感（TS 侧会把请求方法 toUpperCase 后再比）
    const TABLE: [(&str, u8); 8] = [
        ("GET", M_GET),
        ("POST", M_POST),
        ("PUT", M_PUT),
        ("DELETE", M_DELETE),
        ("PATCH", M_PATCH),
        ("HEAD", M_HEAD),
        ("OPTIONS", M_OPTIONS),
        ("CONNECT", M_CONNECT),
    ];
    TABLE
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(method))
        .map(|(_, bit)| *bit)
}

impl MethodSpec {
    fn compile(raw: &str) -> Self {
        let mut spec = MethodSpec::default();
        let text = raw.trim();
        if text.is_empty() {
            // TS：matchMethod 为空按通配处理
            spec.any = true;
            return spec;
        }
        for part in text.split(',') {
            let m = part.trim();
            if m.is_empty() {
                continue;
            }
            if m == "*" {
                spec.any = true;
                continue;
            }
            let upper = m.to_ascii_uppercase();
            match method_bit(&upper) {
                Some(bit) => spec.mask |= bit,
                None => spec.custom.push(upper),
            }
        }
        if spec.mask == 0 && spec.custom.is_empty() {
            spec.any = true;
        }
        spec
    }

    #[inline]
    fn matches(&self, method: &str) -> bool {
        if self.any {
            return true;
        }
        if let Some(bit) = method_bit(method) {
            return self.mask & bit != 0;
        }
        self.custom.iter().any(|m| m.eq_ignore_ascii_case(method))
    }
}

/// 预编译的 glob：正则 + 字面前后缀（先用便宜的字符串比较挡掉大部分请求）。
#[derive(Debug, Clone)]
struct GlobMatcher {
    re: Regex,
    prefix: String,
    suffix: String,
}

impl GlobMatcher {
    fn new(pattern: &str) -> Self {
        let first_wild = pattern.find(['*', '?']);
        let last_wild = pattern.rfind(['*', '?']);
        let prefix = match first_wild {
            Some(i) => pattern[..i].to_string(),
            None => pattern.to_string(),
        };
        let suffix = match last_wild {
            Some(i) => pattern[i + 1..].to_string(),
            None => String::new(),
        };
        Self {
            re: compile_glob(pattern),
            prefix,
            suffix,
        }
    }

    #[inline]
    fn matches(&self, path: &str) -> bool {
        // 必要条件预筛：正则命中 ⇒ 前后缀必然命中。先花 ~ns 挡掉绝大多数。
        if !self.prefix.is_empty() && !path_prefix_eq(path, &self.prefix) {
            return false;
        }
        if !self.suffix.is_empty() && !path_suffix_eq(path, &self.suffix) {
            return false;
        }
        self.re.is_match(path)
    }

    /// 模式的字面前缀是否已经确定首段（含 `/`），能进首段索引。
    fn index_key(&self) -> Option<&str> {
        let first = self.prefix.split('/').next().unwrap_or("");
        if self.prefix.contains('/') {
            Some(first)
        } else {
            None
        }
    }
}

#[inline]
fn path_prefix_eq(path: &str, prefix: &str) -> bool {
    path.len() >= prefix.len() && path.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

#[inline]
fn path_suffix_eq(path: &str, suffix: &str) -> bool {
    path.len() >= suffix.len()
        && path.as_bytes()[path.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

/// 路径匹配器：把 glob 模式编译成一次性的比较结构。
#[derive(Debug, Clone)]
enum PathMatcher {
    /// `*`：命中所有路径（含空路径）
    Any,
    /// 无通配符：精确比较（大小写不敏感）
    Exact(String),
    /// `xxx/*`：等价于 `^xxx/.*$`，即前缀 `xxx/`
    Prefix(String),
    /// 其它通配：预编译正则 + 字面前后缀预筛
    Glob(GlobMatcher),
}

impl PathMatcher {
    #[inline]
    fn matches(&self, path: &str) -> bool {
        match self {
            PathMatcher::Any => true,
            PathMatcher::Exact(s) => {
                s.len() == path.len() && s.as_bytes().eq_ignore_ascii_case(path.as_bytes())
            }
            PathMatcher::Prefix(p) => path_prefix_eq(path, p),
            PathMatcher::Glob(g) => g.matches(path),
        }
    }

    /// 索引键 = 模式的字面首段；首段不确定返回 None（进 fallback 桶）。
    fn index_key(&self) -> Option<&str> {
        match self {
            PathMatcher::Any => None,
            PathMatcher::Exact(s) => Some(first_segment(s)),
            PathMatcher::Prefix(p) => Some(first_segment(p)),
            PathMatcher::Glob(g) => g.index_key(),
        }
    }
}

/// 路径归一化：去掉首尾斜杠（对齐 TS `normalizePath`），零分配。
#[inline]
fn normalize_path(raw: &str) -> &str {
    raw.trim_matches('/')
}

#[inline]
fn first_segment(path: &str) -> &str {
    match path.find('/') {
        Some(i) => &path[..i],
        None => path,
    }
}

/// glob → 正则，转义规则逐字符对齐 TS `globToRegExp`：
/// `*` → `.*`，`?` → `.`，正则元字符转义，整串锚定，大小写不敏感。
fn compile_glob(pattern: &str) -> Regex {
    let mut escaped = String::with_capacity(pattern.len() + 8);
    for ch in pattern.chars() {
        match ch {
            '*' => escaped.push_str(".*"),
            '?' => escaped.push('.'),
            '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    // 编译失败不应发生（已全量转义）；兜底用永不匹配的模式，绝不 panic 在热路径上。
    Regex::new(&format!("(?i)^(?:{escaped})$"))
        .unwrap_or_else(|_| Regex::new("[^\\s\\S]").expect("never-match regex"))
}

fn compile_matcher(raw_pattern: &str) -> PathMatcher {
    let pattern = normalize_path(raw_pattern.trim());
    if pattern == "*" {
        return PathMatcher::Any;
    }
    let has_glob = pattern.contains('*') || pattern.contains('?');
    if !has_glob {
        return PathMatcher::Exact(pattern.to_string());
    }
    // `api/*` → `^api/.*$` ≡ 前缀 `api/`（注意：不含 `api` 本身，与 TS 一致）
    if let Some(head) = pattern.strip_suffix("/*") {
        if !head.contains('*') && !head.contains('?') {
            return PathMatcher::Prefix(format!("{head}/"));
        }
    }
    PathMatcher::Glob(GlobMatcher::new(pattern))
}

#[derive(Debug, Clone)]
struct CompiledRule {
    id: Arc<str>,
    method: MethodSpec,
    matcher: PathMatcher,
    action: RuleAction,
    /// 预解析的请求头改写（None = 该规则不改写）
    rewrite_req_headers: Option<crate::rewrite::HeaderRewriteConfig>,
    /// 预解析的改写步骤（空 = 该规则无步骤）
    rewrite_steps: Vec<crate::rewrite::RewriteStep>,
    /// 预解析的响应头改写（None = 该规则不改写响应头）
    rewrite_res_headers: Option<crate::rewrite::HeaderRewriteConfig>,
    /// 请求体替换原文（None = 不替换）
    rewrite_req_body: Option<Arc<str>>,
}

/// 动作挑选器：对齐 TS 的 `drop > redirect > block > mock`，每类取优先级最高（下标最小）的一条。
/// TS 基准：packages/server/src/proxy/proxy.middleware.ts
///   `动作优先级：drop > redirect > block > mock > rewrite`
#[derive(Debug, Default)]
struct Picker {
    drop_idx: u32,
    redirect_idx: u32,
    redirect_val: Option<(u16, Arc<str>)>,
    deny_idx: u32,
    mock_idx: u32,
    mock_val: Option<(u16, Arc<str>)>,
}

impl Picker {
    fn new() -> Self {
        Self {
            drop_idx: u32::MAX,
            redirect_idx: u32::MAX,
            redirect_val: None,
            deny_idx: u32::MAX,
            mock_idx: u32::MAX,
            mock_val: None,
        }
    }

    #[inline]
    fn offer(&mut self, idx: u32, action: &RuleAction) {
        match action {
            RuleAction::Drop => {
                if idx < self.drop_idx {
                    self.drop_idx = idx;
                }
            }
            RuleAction::Redirect { status, location } => {
                if idx < self.redirect_idx {
                    self.redirect_idx = idx;
                    self.redirect_val = Some((*status, Arc::from(location.as_str())));
                }
            }
            RuleAction::Deny => {
                if idx < self.deny_idx {
                    self.deny_idx = idx;
                }
            }
            RuleAction::Mock { status, body } => {
                if idx < self.mock_idx {
                    self.mock_idx = idx;
                    self.mock_val = Some((*status, Arc::from(body.as_str())));
                }
            }
            RuleAction::Pass => {}
        }
    }

    fn apply(&self, out: &mut MatchOutcome) {
        // 严格按 TS 优先级早退：drop > redirect > deny > mock。
        // 同一请求可能命中多类动作，只有优先级最高的那类进入响应。
        out.drop = self.drop_idx != u32::MAX;
        if out.drop {
            return;
        }
        if let Some(v) = &self.redirect_val {
            out.redirect = Some(v.clone());
            return;
        }
        out.deny = self.deny_idx != u32::MAX;
        if out.deny {
            return;
        }
        out.mock = self.mock_val.clone();
    }
}

/// 编译后的不可变规则快照。
#[derive(Debug, Default)]
pub struct CompiledRuleSet {
    /// 原始规则（控制面 GET /rules 回读、问题排查用）
    source: Vec<Rule>,
    rules: Vec<CompiledRule>,
    /// 首段（小写）→ 规则下标
    index: HashMap<Box<str>, Vec<u32>>,
    /// 首段不确定的规则下标（每次都要评估）
    fallback: Vec<u32>,
    /// `*` 规则下标（命中所有路径）
    any: Vec<u32>,
}

impl CompiledRuleSet {
    /// 编译规则集：过滤 disabled、预编译模式、建立首段索引。
    pub fn compile(rules: Vec<Rule>) -> Self {
        let mut compiled: Vec<CompiledRule> = Vec::with_capacity(rules.len());
        for r in rules.iter().filter(|r| r.enabled) {
            compiled.push(CompiledRule {
                id: Arc::from(r.id.as_str()),
                method: MethodSpec::compile(&r.match_method),
                matcher: compile_matcher(&r.match_path),
                action: r.action.clone(),
                rewrite_req_headers: r
                    .rewrite_req_headers
                    .as_deref()
                    .and_then(crate::rewrite::HeaderRewriteConfig::parse)
                    .filter(|c| !c.is_noop()),
                rewrite_steps: r
                    .rewrite_steps
                    .as_deref()
                    .map(crate::rewrite::parse_steps)
                    .unwrap_or_default(),
                rewrite_res_headers: r
                    .rewrite_res_headers
                    .as_deref()
                    .and_then(crate::rewrite::HeaderRewriteConfig::parse)
                    .filter(|c| !c.is_noop()),
                rewrite_req_body: r
                    .rewrite_req_body
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(Arc::from),
            });
        }

        let mut index: HashMap<Box<str>, Vec<u32>> = HashMap::new();
        let mut fallback = Vec::new();
        let mut any = Vec::new();
        for (i, rule) in compiled.iter().enumerate() {
            let idx = i as u32;
            match &rule.matcher {
                PathMatcher::Any => any.push(idx),
                other => match other.index_key() {
                    Some(key) => index
                        .entry(key.to_ascii_lowercase().into_boxed_str())
                        .or_default()
                        .push(idx),
                    None => fallback.push(idx),
                },
            }
        }

        Self {
            source: rules,
            rules: compiled,
            index,
            fallback,
            any,
        }
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    /// 命中规则里是否有请求侧改写（热路径快速判定，避免白跑改写链）。
    #[inline]
    pub fn has_rewrite_for(&self, matched_idx: &[u32]) -> bool {
        matched_idx.iter().any(|&i| {
            self.rules
                .get(i as usize)
                .map(|r| r.rewrite_req_headers.is_some() || !r.rewrite_steps.is_empty())
                .unwrap_or(false)
        })
    }

    /// 命中规则里是否有**响应侧**改写（响应头改写或 `dir=res` 步骤）。
    ///
    /// 与请求侧分开判定：响应路径在拿到上游响应后才跑，没有配置时零开销。
    #[inline]
    pub fn has_response_rewrite_for(&self, matched_idx: &[u32]) -> bool {
        matched_idx.iter().any(|&i| {
            self.rules
                .get(i as usize)
                .map(|r| r.rewrite_res_headers.is_some() || !r.rewrite_steps.is_empty())
                .unwrap_or(false)
        })
    }

    /// 命中规则要替换成的请求体（取**最后一条**有值的，对齐 TS reverse().find()）。
    pub fn request_body_override(&self, matched_idx: &[u32]) -> Option<Arc<str>> {
        matched_idx
            .iter()
            .filter_map(|&i| self.rules.get(i as usize))
            .filter_map(|r| r.rewrite_req_body.clone())
            .next_back()
    }

    /// 命中规则是否含**响应体** jsonPath 改写步骤（热路径快速判定）。
    ///
    /// 含此类步骤时必须：① 请求侧强制 `accept-encoding: identity`（避免 gzip 体无法解析）；
    /// ② 响应侧缓冲完整 body 做 JSON 改写。没有时零开销、保持流式转发。
    #[inline]
    pub fn has_body_rewrite_for(&self, matched_idx: &[u32]) -> bool {
        matched_idx.iter().any(|&i| {
            self.rules
                .get(i as usize)
                .map(|r| {
                    r.rewrite_steps
                        .iter()
                        .any(|s| matches!(s, crate::rewrite::RewriteStep::JsonPath { .. }))
                })
                .unwrap_or(false)
        })
    }

    /// 对缓冲的响应体应用 jsonPath 改写步骤（对齐 TS `patchBody`）。
    ///
    /// 按命中顺序依次应用每条规则的 jsonPath 步骤；value 为字符串时走模板解析；
    /// body 非 JSON 对象 / 解析失败时原样返回 None（不改字节、不改长度）。
    /// @return Some(新 body 字节) 表示发生了改写，None 表示未改写。
    pub fn apply_body_rewrites(
        &self,
        matched_idx: &[u32],
        body: &[u8],
        ctx: &crate::template::TemplateCtx<'_>,
    ) -> Option<Vec<u8>> {
        let mut parsed: serde_json::Value = serde_json::from_slice(body).ok()?;
        // TS patchBody 要求解析结果是对象（排除数组与标量）
        if !parsed.is_object() {
            return None;
        }
        let mut touched = false;
        for &i in matched_idx {
            let Some(rule) = self.rules.get(i as usize) else {
                continue;
            };
            for step in &rule.rewrite_steps {
                if let crate::rewrite::RewriteStep::JsonPath { path, value } = step {
                    // 字符串值走模板解析（对齐 TS `resolveTemplate`）；其余类型原样下发
                    let resolved = match value {
                        serde_json::Value::String(s) => {
                            serde_json::Value::String(crate::template::resolve_template(s, ctx))
                        }
                        other => other.clone(),
                    };
                    if crate::rewrite::apply_json_path(&mut parsed, path, resolved) {
                        touched = true;
                    }
                }
            }
        }
        if touched {
            serde_json::to_vec(&parsed).ok()
        } else {
            None
        }
    }

    /// 命中规则是否含脚本步（供排查/统计；真正的回退由 server 侧守卫决定）。
    pub fn has_script_step_for(&self, matched_idx: &[u32]) -> bool {
        matched_idx.iter().any(|&i| {
            self.rules
                .get(i as usize)
                .map(|r| crate::rewrite::has_script_step(&r.rewrite_steps))
                .unwrap_or(false)
        })
    }

    /// 按命中顺序（优先级顺序）应用请求头改写链。
    ///
    /// 与 TS 请求期口径一致：命中规则按优先级从低到高（先命中的先跑，后面的覆盖前面），
    /// 每条规则的改写基于上一条的结果。没有改写规则时原样返回（零分配）。
    pub fn apply_rewrites(
        &self,
        matched_idx: &[u32],
        headers: &crate::rewrite::HeaderMap,
        ctx: &crate::template::TemplateCtx<'_>,
    ) -> Option<crate::rewrite::HeaderMap> {
        let mut ws = crate::rewrite::StepWorkspace {
            req_headers: headers.clone(),
            ..Default::default()
        };
        let mut touched = false;
        for &i in matched_idx {
            let Some(rule) = self.rules.get(i as usize) else {
                continue;
            };
            if let Some(cfg) = rule.rewrite_req_headers.as_ref() {
                ws.req_headers = crate::rewrite::apply_header_rewrite(
                    &ws.req_headers,
                    cfg,
                    crate::rewrite::Direction::Req,
                );
                touched = true;
            }
            if !rule.rewrite_steps.is_empty() {
                crate::rewrite::run_request_steps(&rule.rewrite_steps, &mut ws, ctx);
                touched = true;
            }
        }
        if touched {
            Some(ws.req_headers)
        } else {
            None
        }
    }

    /// 按命中顺序应用**响应侧**改写（响应头改写 + `dir=res` 步骤）。
    ///
    /// 与请求侧同构：命中规则按优先级顺序依次应用，后置规则覆盖前置结果。
    /// 保护头按响应方向判定（`content-encoding` / `content-length` 等不可改）。
    pub fn apply_response_rewrites(
        &self,
        matched_idx: &[u32],
        headers: &crate::rewrite::HeaderMap,
        ctx: &crate::template::TemplateCtx<'_>,
    ) -> Option<crate::rewrite::HeaderMap> {
        let mut ws = crate::rewrite::StepWorkspace {
            res_headers: headers.clone(),
            ..Default::default()
        };
        let mut touched = false;
        for &i in matched_idx {
            let Some(rule) = self.rules.get(i as usize) else {
                continue;
            };
            if let Some(cfg) = rule.rewrite_res_headers.as_ref() {
                ws.res_headers = crate::rewrite::apply_header_rewrite(
                    &ws.res_headers,
                    cfg,
                    crate::rewrite::Direction::Res,
                );
                touched = true;
            }
            if !rule.rewrite_steps.is_empty() {
                crate::rewrite::run_response_steps(&rule.rewrite_steps, &mut ws, ctx);
                touched = true;
            }
        }
        if touched {
            Some(ws.res_headers)
        } else {
            None
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// 原始规则（含 disabled 的，用于控制面回读）。
    pub fn rules(&self) -> &[Rule] {
        &self.source
    }

    #[inline]
    fn consider(
        &self,
        idx: u32,
        method: &str,
        path: &str,
        hits: &mut Vec<(u32, Arc<str>)>,
        pick: &mut Picker,
    ) {
        let rule = &self.rules[idx as usize];
        if !rule.method.matches(method) || !rule.matcher.matches(path) {
            return;
        }
        hits.push((idx, rule.id.clone()));
        pick.offer(idx, &rule.action);
    }

    fn finish(out: &mut MatchOutcome, mut hits: Vec<(u32, Arc<str>)>, pick: &Picker) {
        pick.apply(out);
        if !hits.is_empty() {
            hits.sort_unstable_by_key(|(idx, _)| *idx);
            out.matched.reserve(hits.len());
            out.matched_idx.reserve(hits.len());
            for (idx, id) in hits.drain(..) {
                out.matched_idx.push(idx);
                out.matched.push(id);
            }
        }
        // 把缓冲还回去，下一请求复用容量（稳态零分配）
        out.scratch = hits;
    }

    /// 热路径入口：匹配一条请求，结果写入 `out`（复用缓冲区，避免每次分配）。
    pub fn evaluate(&self, method: &str, raw_path: &str, out: &mut MatchOutcome) {
        out.clear();
        let path = normalize_path(raw_path);

        // 首段键：栈上小写化，避免为 HashMap 查询分配 String。
        let mut buf = [0u8; 64];
        let seg = first_segment(path);
        let key = ascii_lower_into(seg, &mut buf);

        let mut hits = std::mem::take(&mut out.scratch);
        hits.clear();
        let mut pick = Picker::new();

        match key {
            Some(key) => {
                for &i in &self.any {
                    self.consider(i, method, path, &mut hits, &mut pick);
                }
                if let Some(list) = self.index.get(key) {
                    for &i in list {
                        self.consider(i, method, path, &mut hits, &mut pick);
                    }
                }
                for &i in &self.fallback {
                    self.consider(i, method, path, &mut hits, &mut pick);
                }
            }
            // 首段过长/非 ASCII：退化为全量扫描（语义不变，只是不走索引）
            None => {
                for i in 0..self.rules.len() as u32 {
                    self.consider(i, method, path, &mut hits, &mut pick);
                }
            }
        }

        Self::finish(out, hits, &pick);
    }

    /// 基线实现：不使用索引与前后缀预筛，全量线性扫描。
    /// 仅用于基准对照（A/B 量化数据结构收益），线上不走这里。
    pub fn evaluate_linear(&self, method: &str, raw_path: &str, out: &mut MatchOutcome) {
        out.clear();
        let path = normalize_path(raw_path);
        let mut hits = std::mem::take(&mut out.scratch);
        hits.clear();
        let mut pick = Picker::new();
        for i in 0..self.rules.len() as u32 {
            let rule = &self.rules[i as usize];
            // 只跳过索引优化，匹配语义保持一致
            if !rule.method.matches(method) || !rule.matcher.matches(path) {
                continue;
            }
            hits.push((i, rule.id.clone()));
            pick.offer(i, &rule.action);
        }
        Self::finish(out, hits, &pick);
    }
}

/// ASCII 小写化到栈缓冲；超长或含非 ASCII 返回 None（调用方退化为全量扫描）。
#[inline]
fn ascii_lower_into<'a>(s: &str, buf: &'a mut [u8; 64]) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() > buf.len() {
        return None;
    }
    for (i, b) in bytes.iter().enumerate() {
        if !b.is_ascii() {
            return None;
        }
        buf[i] = b.to_ascii_lowercase();
    }
    std::str::from_utf8(&buf[..bytes.len()]).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: &str, method: &str, path: &str, action: RuleAction) -> Rule {
        Rule {
            id: id.into(),
            match_method: method.into(),
            match_path: path.into(),
            action,
            enabled: true,
            rewrite_req_headers: None,
            rewrite_res_headers: None,
            rewrite_req_body: None,
            rewrite_steps: None,
        }
    }

    fn eval(rules: Vec<Rule>, method: &str, path: &str) -> MatchOutcome {
        let set = CompiledRuleSet::compile(rules);
        let mut out = MatchOutcome::default();
        set.evaluate(method, path, &mut out);
        out
    }

    #[test]
    fn exact_and_root_semantics_match_ts() {
        // 空模式与 "/" 都只命中根路径（TS v0.10.1 修正后的口径）
        let r = vec![rule("root", "*", "", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/").deny);
        assert!(eval(r.clone(), "GET", "").deny);
        assert!(!eval(r.clone(), "GET", "/a").deny);

        let r = vec![rule("root", "*", "/", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/").deny);
        assert!(!eval(r, "GET", "/a").deny);
    }

    #[test]
    fn wildcard_semantics_match_ts() {
        // "*" 命中所有
        assert!(eval(vec![rule("all", "*", "*", RuleAction::Deny)], "GET", "/x/y").deny);
        // "/*" 归一化为 "*"
        assert!(eval(vec![rule("all", "*", "/*", RuleAction::Deny)], "GET", "/x").deny);
        // "api/*" 是前缀 "api/"，不含 "api" 本身（请求 "/api/" 归一化为 "api"，同样不命中）
        let r = vec![rule("p", "*", "api/*", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/api/v1").deny);
        assert!(!eval(r.clone(), "GET", "/api/").deny);
        assert!(!eval(r.clone(), "GET", "/api").deny);
        assert!(!eval(r.clone(), "GET", "/other/api/x").deny);
        // 中缀通配
        let r = vec![rule("g", "*", "*.js", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/static/app.js").deny);
        assert!(!eval(r, "GET", "/static/app.css").deny);
        // ? 单字符
        let r = vec![rule("q", "*", "a?c", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/abc").deny);
        assert!(!eval(r, "GET", "/abbc").deny);
    }

    #[test]
    fn case_insensitive_like_ts() {
        let r = vec![rule("c", "*", "/API/*", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/api/v1").deny);
        assert!(eval(r, "GET", "/Api/V1").deny);
        assert!(eval(vec![rule("e", "*", "/Foo", RuleAction::Deny)], "GET", "/foo").deny);
        // glob 的大小写不敏感也要保持
        assert!(eval(vec![rule("s", "*", "*.JS", RuleAction::Deny)], "GET", "/a/app.js").deny);
    }

    #[test]
    fn multi_method_and_wildcard() {
        let r = vec![rule("m", "GET,POST", "/x", RuleAction::Deny)];
        assert!(eval(r.clone(), "GET", "/x").deny);
        assert!(eval(r.clone(), "POST", "/x").deny);
        assert!(!eval(r.clone(), "PUT", "/x").deny);
        // 小写方法名也要能匹配
        assert!(eval(r.clone(), "get", "/x").deny);
        // 空方法 = 通配
        assert!(eval(vec![rule("m", "", "/x", RuleAction::Deny)], "DELETE", "/x").deny);
    }

    #[test]
    fn action_priority_matches_ts() {
        // TS：drop > redirect > block > mock，每类取优先级最高（下标最小）的一条
        let rules = vec![
            rule("mock1", "*", "*", RuleAction::Mock { status: 201, body: "m".into() }),
            rule("block1", "*", "*", RuleAction::Deny),
            rule("drop1", "*", "*", RuleAction::Drop),
        ];
        let out = eval(rules, "GET", "/x");
        assert!(out.drop);
        assert!(out.mock.is_none());
        assert_eq!(out.matched.len(), 3);

        let rules = vec![
            rule("mock1", "*", "*", RuleAction::Mock { status: 201, body: "m".into() }),
            rule("block1", "*", "*", RuleAction::Deny),
        ];
        let out = eval(rules, "GET", "/x");
        assert!(out.deny);
        assert!(out.mock.is_none());

        let rules = vec![rule("mock1", "*", "*", RuleAction::Mock { status: 201, body: "m".into() })];
        let out = eval(rules, "GET", "/x");
        assert_eq!(out.mock.as_ref().map(|(s, _)| *s), Some(201));
    }

    #[test]
    fn redirect_priority_and_payload() {
        // redirect 优先级高于 deny/mock、低于 drop；载荷 status + location 原样透出。
        let rules = vec![
            rule("mock1", "*", "*", RuleAction::Mock { status: 201, body: "m".into() }),
            rule("deny1", "*", "*", RuleAction::Deny),
            rule("redir1", "*", "/go", RuleAction::Redirect { status: 302, location: "https://bots.example.com".into() }),
        ];
        let out = eval(rules, "GET", "/go");
        assert_eq!(out.redirect.as_ref().map(|(s, l)| (*s, l.as_ref())), Some((302, "https://bots.example.com")));
        assert!(!out.deny);
        assert!(out.mock.is_none());

        // drop 压过 redirect
        let rules = vec![
            rule("redir1", "*", "/go", RuleAction::Redirect { status: 302, location: "/x".into() }),
            rule("drop1", "*", "/go", RuleAction::Drop),
        ];
        let out = eval(rules, "GET", "/go");
        assert!(out.drop);
        assert!(out.redirect.is_none());

        // 不同路径不误命中
        let rules = vec![rule("redir1", "*", "/go", RuleAction::Redirect { status: 301, location: "/x".into() })];
        let out = eval(rules, "GET", "/other");
        assert!(out.redirect.is_none());
    }

    #[test]
    fn disabled_rules_are_ignored() {
        let mut r = rule("d", "*", "*", RuleAction::Drop);
        r.enabled = false;
        let out = eval(vec![r], "GET", "/x");
        assert!(!out.drop);
        assert!(out.matched.is_empty());
    }

    #[test]
    fn index_and_fallback_buckets_both_work() {
        let rules = vec![
            rule("exact", "*", "/api/users", RuleAction::Deny),
            rule("glob", "*", "*/health", RuleAction::Mock { status: 200, body: "ok".into() }),
            rule("any", "*", "*", RuleAction::Pass),
        ];
        let out = eval(rules.clone(), "GET", "/api/users");
        assert_eq!(out.matched.len(), 2); // exact + any
        assert!(out.deny);

        let out = eval(rules, "GET", "/v1/health");
        assert_eq!(out.matched.len(), 2); // glob(fallback) + any
        assert_eq!(out.matched[0].as_ref(), "glob");
    }

    #[test]
    fn glob_with_literal_first_segment_is_indexed() {
        // "/api/*.js" 的字面前缀已确定首段 → 进 "api" 桶；
        // 请求首段不是 api 时，连正则都不用跑。
        let set = CompiledRuleSet::compile(vec![
            rule("js", "*", "/api/*.js", RuleAction::Deny),
            rule("other", "*", "/static/*", RuleAction::Deny),
        ]);
        assert_eq!(set.index.get("api").map(|v| v.len()), Some(1));
        assert_eq!(set.index.get("static").map(|v| v.len()), Some(1));
        assert!(set.fallback.is_empty());

        let mut out = MatchOutcome::default();
        set.evaluate("GET", "/api/a/b.js", &mut out);
        assert!(out.deny);
        set.evaluate("GET", "/api/a/b.css", &mut out);
        assert!(!out.deny);
    }

    #[test]
    fn glob_prefilter_never_false_negatives() {
        // 前后缀预筛是必要条件，不能把该命中的挡掉
        for (pattern, path) in [
            ("*.js", "/a/b.js"),
            ("*/health", "/v1/health"),
            ("a*c", "/abbbc"),
            ("a*c", "/ac"),
            ("/api/*/x", "/api/v1/x"),
            ("*", "/anything"),
            ("*.JS", "/a/b.js"),
        ] {
            let out = eval(vec![rule("g", "*", pattern, RuleAction::Deny)], "GET", path);
            assert!(out.deny, "预筛误杀: pattern={pattern} path={path}");
        }
    }

    #[test]
    fn non_ascii_path_falls_back_and_still_matches() {
        let out = eval(vec![rule("zh", "*", "/中文/*", RuleAction::Deny)], "GET", "/中文/页面");
        assert!(out.deny);
        let out = eval(vec![rule("zh", "*", "/中文/*", RuleAction::Deny)], "GET", "/其他");
        assert!(!out.deny);
    }

    #[test]
    fn long_first_segment_falls_back() {
        let long = "a".repeat(120);
        let path = format!("/{long}/x");
        let out = eval(vec![rule("l", "*", &format!("{long}/*"), RuleAction::Deny)], "GET", &path);
        assert!(out.deny);
    }

    #[test]
    fn linear_and_indexed_agree() {
        let rules = vec![
            rule("a", "GET", "/api/*", RuleAction::Pass),
            rule("b", "*", "/api/users", RuleAction::Deny),
            rule("c", "POST", "/api/*", RuleAction::Mock { status: 202, body: "x".into() }),
            rule("d", "*", "*", RuleAction::Pass),
            rule("e", "*", "*.json", RuleAction::Deny),
        ];
        let set = CompiledRuleSet::compile(rules);
        for (m, p) in [
            ("GET", "/api/users"),
            ("POST", "/api/users"),
            ("GET", "/x.json"),
            ("GET", "/"),
            ("DELETE", "/api/1"),
        ] {
            let mut a = MatchOutcome::default();
            let mut b = MatchOutcome::default();
            set.evaluate(m, p, &mut a);
            set.evaluate_linear(m, p, &mut b);
            assert_eq!(a.matched, b.matched, "matched 不一致: {m} {p}");
            assert_eq!(a.drop, b.drop);
            assert_eq!(a.deny, b.deny);
            assert_eq!(a.mock, b.mock);
        }
    }

    #[test]
    fn outcome_buffer_is_reused_across_calls() {
        let set = CompiledRuleSet::compile(vec![rule("r", "*", "*", RuleAction::Deny)]);
        let mut out = MatchOutcome::default();
        set.evaluate("GET", "/a", &mut out);
        let cap_after_first = out.matched.capacity();
        assert!(cap_after_first > 0);
        // 第二次调用仍应复用同一块缓冲（不重新分配）
        set.evaluate("GET", "/b", &mut out);
        assert_eq!(out.matched.capacity(), cap_after_first);
        assert_eq!(out.matched.len(), 1);
    }
}
