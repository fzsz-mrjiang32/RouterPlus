-- 头像：存 data URL（限制 256 KiB），随 /api/auth/me 返回；不做静态文件目录。
ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '';
