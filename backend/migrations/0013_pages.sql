-- Pages（ADR 0005 第 2 步）：一个 Page = 托管文件根下的一个目录 + 一个域名。
-- 数据面按 Host 命中后，先走封禁 / Under Attack / 规则链，再由 Pages 接手静态文件。
-- dir 是相对 <data_dir>/files 的路径，逐段校验由 files::safe_rel 负责。
CREATE TABLE pages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  domain     TEXT    NOT NULL UNIQUE,   -- 小写 Host，不含端口
  dir        TEXT    NOT NULL DEFAULT '', -- 相对 files 根；'' = 根目录
  spa        INTEGER NOT NULL DEFAULT 0,  -- 1 = 找不到文件时回落到 dir/index.html
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_pages_domain ON pages(domain);
