-- v0.9.1 增量（F11.3 上传大小限制可配置 / F11.4 文件管理增强）
-- 追加式迁移：只 CREATE TABLE / ADD COLUMN，带默认值，不改列不删列。

-- AppConfig：文件管理上传单文件上限（字节，默认 2MB=2097152，与 v0.9.0 硬编码值一致）
ALTER TABLE "AppConfig" ADD COLUMN "maxUploadBytes" INTEGER NOT NULL DEFAULT 2097152;

-- 托管文件夹（F11.4 新建文件夹）：单层目录，元数据层实现，磁盘仍为 rule-assets 平铺
CREATE TABLE IF NOT EXISTS "ManagedFolder" (
    "id"        TEXT NOT NULL PRIMARY KEY,
    "name"      TEXT NOT NULL UNIQUE,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ManagedFile：归属文件夹（可空 = 根目录；删除文件夹时文件回根目录）
ALTER TABLE "ManagedFile" ADD COLUMN "folderId" TEXT;

CREATE INDEX IF NOT EXISTS "ManagedFile_folderId_idx" ON "ManagedFile"("folderId");
