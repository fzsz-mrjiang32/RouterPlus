-- 0016 的回滚：按 0003 之后的形状重建空表（历史 WAF 数据不恢复——它已经被 0012 导入成规则）。
-- 只为让 0003/0001 的回滚脚本能继续执行。
CREATE TABLE waf_rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  kind       TEXT    NOT NULL DEFAULT 'path',
  pattern    TEXT    NOT NULL,
  action     TEXT    NOT NULL DEFAULT 'block',
  created_at INTEGER NOT NULL,
  site_id    INTEGER
);
