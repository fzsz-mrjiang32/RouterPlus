-- v2.0.0-a14：CDN 缓存规则
CREATE TABLE "CacheRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT,
    "pathPrefix" TEXT NOT NULL DEFAULT '/',
    "enabled" INTEGER NOT NULL DEFAULT 1,
    "ttlSeconds" INTEGER NOT NULL DEFAULT 60,
    "queryMode" TEXT NOT NULL DEFAULT 'all',
    "queryAllow" TEXT NOT NULL DEFAULT '',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "CacheRule_siteId_enabled_idx" ON "CacheRule"("siteId", "enabled");
