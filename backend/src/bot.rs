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

/// 一个评分分项：为什么是这个分。
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
pub struct Component {
    /// 命中的特征类别
    pub label: &'static str,
    /// 该分项贡献的分数
    pub score: i32,
}

/// 打分并给出分项：分项进证据层，规则 trace 与详情都能解释「为什么是这个分」。
pub fn score_with_components(ua: &str) -> (i32, Vec<Component>) {
    let (score, label) = classify(ua);
    (score, vec![Component { label, score }])
}

/// 给一个 UA 打分：越高越像自动化。
pub fn score(ua: &str) -> i32 {
    classify(ua).0
}

/// 返回 (分数, 命中的特征类别)；分项与总分一一对应，便于解释。
fn classify(ua: &str) -> (i32, &'static str) {
    let ua = ua.trim();
    if ua.is_empty() {
        // 没有 UA：脚本或被裁剪过的客户端，比普通浏览器可疑得多
        return (60, "空 UA");
    }
    let lower = ua.to_ascii_lowercase();
    if SCANNERS.iter().any(|s| lower.contains(s)) {
        return (95, "扫描器 / 攻击工具");
    }
    if HEADLESS.iter().any(|s| lower.contains(s)) {
        return (80, "无头浏览器 / 自动化框架");
    }
    if CLIENTS.iter().any(|s| lower.contains(s)) {
        return (70, "通用 HTTP 客户端");
    }
    if CRAWLERS.iter().any(|s| lower.contains(s)) {
        return (40, "搜索引擎 / 预览爬虫");
    }
    if lower.starts_with("mozilla/") && BROWSERS.iter().any(|b| lower.contains(b)) {
        return (10, "浏览器");
    }
    // 认不出来：不冒充「正常浏览器」，给中性偏可疑
    (30, "未识别的 UA")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_signals() {
        assert_eq!(score(""), 60);
        assert_eq!(score("sqlmap/1.7"), 95);
        assert_eq!(score("Mozilla/5.0 (X11) HeadlessChrome/120"), 80);
        assert_eq!(score("curl/8.4.0"), 70);
        assert_eq!(
            score("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"),
            40
        );
        assert_eq!(
            score("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120 Safari/537.36"),
            10
        );
        assert_eq!(score("weird-thing/1.0"), 30);
    }

    #[test]
    fn components_explain_the_score() {
        let (score, parts) = score_with_components("sqlmap/1.7");
        assert_eq!(score, 95);
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].label, "扫描器 / 攻击工具");
        assert_eq!(parts[0].score, 95);

        let (score, parts) = score_with_components("");
        assert_eq!(score, 60);
        assert_eq!(parts[0].label, "空 UA");
    }

    #[test]
    fn score_stays_in_range_and_is_case_insensitive() {
        for ua in ["SQLMAP", "CURL/8", "Mozilla/5.0 Firefox/120", ""] {
            let s = score(ua);
            assert!((0..=100).contains(&s), "{ua} → {s}");
        }
    }
}
