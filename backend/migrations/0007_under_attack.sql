-- Under Attack（P3）：模式与速率是热生效的运行期参数（runtime_cfg），
-- 白名单单独成表：条数少、要能逐条审计，也方便以后按站点/路径细分。
CREATE TABLE attack_whitelist (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT    NOT NULL,              -- ip | path
  value      TEXT    NOT NULL,              -- IP/CIDR 或路径前缀
  created_at INTEGER NOT NULL,
  UNIQUE(kind, value)
);
