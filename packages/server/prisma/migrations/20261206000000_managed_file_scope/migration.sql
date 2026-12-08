-- v0.9.5：ManagedFile 增加上传通道标记（scope）。
-- files = 文件管理页上传；ruleAssets = 规则响应资产通道（rule-asset/upload）。
-- 两者磁盘同一目录（data/rule-assets），仅浏览层区分。
-- 存量数据不迁移不移动：默认 'files'，历史规则资产仍可在文件管理「全部」视角看到。
ALTER TABLE "ManagedFile" ADD COLUMN "scope" TEXT NOT NULL DEFAULT 'files';
