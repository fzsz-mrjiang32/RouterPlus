-- v1 增量数据模型：TrafficLog 爬虫字段 + 爬虫路径标记表 + 文件管理元数据表。
-- 追加式 DDL，不删列不改列；新列带默认值，兼容旧库。
-- 说明：配置加密导出是即时生成、不落库，审计复用既有 AuditLog，故不新增 ConfigSnapshot 表。

ALTER TABLE "TrafficLog" ADD COLUMN "crawlerScore" INTEGER;
ALTER TABLE "TrafficLog" ADD COLUMN "crawlerLabel" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "crawlerManualFlag" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "TrafficLog" ADD COLUMN "crawlerHits" TEXT;

CREATE TABLE "CrawlerPathMark" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "path" TEXT NOT NULL,
  "matchType" TEXT NOT NULL DEFAULT 'prefix',
  "note" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "CrawlerPathMark_path_idx" ON "CrawlerPathMark"("path");

CREATE TABLE "ManagedFile" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "assetName" TEXT NOT NULL UNIQUE,
  "originalName" TEXT NOT NULL,
  "contentType" TEXT NOT NULL,
  "size" INTEGER NOT NULL,
  "uploadedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "note" TEXT
);
