-- Pages 归属站点（#20）：NULL = 全局（只评估全局规则）；
-- 绑定站点后，Pages 域名会按该站点的规则链评估。
ALTER TABLE pages ADD COLUMN site_id INTEGER REFERENCES sites(id) ON DELETE CASCADE;
