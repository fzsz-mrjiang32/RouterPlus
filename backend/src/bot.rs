//! 爬虫评分（ADR 0004 第 5 步）：0–100，只作为规则条件与流量展示，不单独拦截。
//!
//! 评分只来自请求自身可验证的事实（UA 特征），不做反向 DNS、不猜 ASN 归属：
//! 没有可靠数据源就不给分，宁可少判也不制造假信号。

/// 明确的扫描器 / 攻击工具：直接给满分档。
const SCANNERS: &[&str] = &[
    "sqlmap",
    "nikto",
    "nmap",
    "masscan",
    "zgrab",
    "nuclei",
    "acunetix",
    "nessus",
    "openvas",
    "wpscan",
    "dirbuster",
    "gobuster",
    "ffuf",
    "wfuzz",
    "havij",
    "metasploit",
];

/// 通用 HTTP 客户端：自动化，但不必然是攻击。
const CLIENTS: &[&str] = &[
    "curl/",
    "wget",
    "python-requests",
    "python-urllib",
    "go-http-client",
    "java/",
    "libwww-perl",
    "okhttp",
    "axios/",
    "node-fetch",
    "httpclient",
    "postmanruntime",
    "insomnia/",
    "apache-httpclient",
    "powershell",
];

/// 无头浏览器 / 自动化框架。
const HEADLESS: &[&str] = &[
    "headlesschrome",
    "phantomjs",
    "puppeteer",
    "playwright",
    "selenium",
    "cypress",
    "webdriver",
];

/// 搜索引擎爬虫：机器人，但通常应该放行。
const CRAWLERS: &[&str] = &[
    "googlebot",
    "bingbot",
    "duckduckbot",
    "baiduspider",
    "yandexbot",
    "slurp",
    "applebot",
    "facebookexternalhit",
    "twitterbot",
    "telegrambot",
    "discordbot",
    "slackbot",
    "ahrefsbot",
    "semrushbot",
    "mj12bot",
    "petalbot",
    "bytespider",
];

const BROWSERS: &[&str] = &["chrome/", "firefox/", "safari/", "edg/", "opr/", "trident/"];

/// 各类别 UA 的评分档位：runtime 可配置（设置页保存，保存期校验 0–100）。
///
/// 默认值就是原来的代码内常量；调整档位即可让同一条 `bot_score` 规则
/// 对同一请求翻转判定（#19 验收项：bounded inputs and thresholds in runtime configuration）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScoreConfig {
    /// 空 UA
    pub empty: i32,
    /// 扫描器 / 攻击工具
    pub scanner: i32,
    /// 无头浏览器 / 自动化框架
    pub headless: i32,
    /// 通用 HTTP 客户端
    pub client: i32,
    /// 搜索引擎 / 社交预览爬虫
    pub crawler: i32,
    /// 浏览器
    pub browser: i32,
    /// 未识别的 UA
    pub unknown: i32,
}

impl Default for ScoreConfig {
    fn default() -> Self {
        Self {
            empty: 60,
            scanner: 95,
            headless: 80,
            client: 70,
            crawler: 40,
            browser: 10,
            unknown: 30,
        }
    }
}

/// 一个评分分项：为什么是这个分。
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct Component {
    /// 命中的特征类别
    pub label: &'static str,
    /// 该分项贡献的分数
    pub score: i32,
}

/// 打分并给出分项：分项进证据层，规则 trace 与详情都能解释「为什么是这个分」。
pub fn score_with_components(ua: &str, cfg: &ScoreConfig) -> (i32, Vec<Component>) {
    let (score, label) = classify(ua, cfg);
    (score, vec![Component { label, score }])
}

/// 给一个 UA 打分：越高越像自动化。
pub fn score(ua: &str, cfg: &ScoreConfig) -> i32 {
    classify(ua, cfg).0
}

/// 返回 (分数, 命中的特征类别)；分项与总分一一对应，便于解释。
fn classify(ua: &str, cfg: &ScoreConfig) -> (i32, &'static str) {
    let ua = ua.trim();
    if ua.is_empty() {
        // 没有 UA：脚本或被裁剪过的客户端，比普通浏览器可疑得多
        return (cfg.empty, "空 UA");
    }
    let lower = ua.to_ascii_lowercase();
    if SCANNERS.iter().any(|s| lower.contains(s)) {
        return (cfg.scanner, "扫描器 / 攻击工具");
    }
    if HEADLESS.iter().any(|s| lower.contains(s)) {
        return (cfg.headless, "无头浏览器 / 自动化框架");
    }
    if CLIENTS.iter().any(|s| lower.contains(s)) {
        return (cfg.client, "通用 HTTP 客户端");
    }
    if CRAWLERS.iter().any(|s| lower.contains(s)) {
        return (cfg.crawler, "搜索引擎 / 预览爬虫");
    }
    if lower.starts_with("mozilla/") && BROWSERS.iter().any(|b| lower.contains(b)) {
        return (cfg.browser, "浏览器");
    }
    // 认不出来：不冒充「正常浏览器」，给中性偏可疑
    (cfg.unknown, "未识别的 UA")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_signals() {
        let cfg = ScoreConfig::default();
        assert_eq!(score("", &cfg), 60);
        assert_eq!(score("sqlmap/1.7", &cfg), 95);
        assert_eq!(score("Mozilla/5.0 (X11) HeadlessChrome/120", &cfg), 80);
        assert_eq!(score("curl/8.4.0", &cfg), 70);
        assert_eq!(
            score(
                "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
                &cfg
            ),
            40
        );
        assert_eq!(
            score(
                "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120 Safari/537.36",
                &cfg
            ),
            10
        );
        assert_eq!(score("weird-thing/1.0", &cfg), 30);
    }

    #[test]
    fn components_explain_the_score() {
        let cfg = ScoreConfig::default();
        let (score, parts) = score_with_components("sqlmap/1.7", &cfg);
        assert_eq!(score, 95);
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].label, "扫描器 / 攻击工具");
        assert_eq!(parts[0].score, 95);

        let (score, parts) = score_with_components("", &cfg);
        assert_eq!(score, 60);
        assert_eq!(parts[0].label, "空 UA");
    }

    #[test]
    fn score_stays_in_range_and_is_case_insensitive() {
        let cfg = ScoreConfig::default();
        for ua in ["SQLMAP", "CURL/8", "Mozilla/5.0 Firefox/120", ""] {
            let s = score(ua, &cfg);
            assert!((0..=100).contains(&s), "{ua} → {s}");
        }
    }

    #[test]
    fn thresholds_come_from_config_not_constants() {
        // 同一 UA，换一档评分就变：判定跟着配置走，不跟代码走（#19）
        let mut cfg = ScoreConfig::default();
        assert_eq!(score("Googlebot/2.1", &cfg), 40);
        cfg.crawler = 90;
        assert_eq!(score("Googlebot/2.1", &cfg), 90);
    }
}
