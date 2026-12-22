-- GeoIP 与爬虫评分（ADR 0004 第 4/5 步）。
-- 摘要层补三列：国家（ISO-3166 alpha-2，空 = unknown）、ASN（0 = unknown）、爬虫评分（0–100）。
-- 追加在末尾，保持 append-only：旧数据读出来是空/0，不影响已有查询。
ALTER TABLE traffic_logs ADD COLUMN country   TEXT    NOT NULL DEFAULT '';
ALTER TABLE traffic_logs ADD COLUMN asn       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE traffic_logs ADD COLUMN bot_score INTEGER NOT NULL DEFAULT 0;

-- 本地 MMDB 的查询结果缓存（TTL 7 天，由后台清理）。
-- 只缓存「查得到」的结果：unknown 不写库，避免把「暂时查不到」固化成事实。
CREATE TABLE geo_cache (
  ip         TEXT    PRIMARY KEY,
  country    TEXT    NOT NULL DEFAULT '',
  asn        INTEGER NOT NULL DEFAULT 0,
  asn_org    TEXT    NOT NULL DEFAULT '',
  source     TEXT    NOT NULL DEFAULT 'local', -- local | mmdb
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_geo_cache_updated ON geo_cache(updated_at);
