-- 0013 的回滚：Pages 绑定整表删除；托管文件本身留在 data/files，不动用户数据。
DROP INDEX IF EXISTS idx_pages_domain;
DROP TABLE IF EXISTS pages;
