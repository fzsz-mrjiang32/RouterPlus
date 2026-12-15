-- v2.0.0-b2 二期：集群节点统计、CDN 变体策略与 stale-while-revalidate
ALTER TABLE "ClusterNode" ADD COLUMN "stats" TEXT;
ALTER TABLE "CacheRule" ADD COLUMN "varyMode" TEXT NOT NULL DEFAULT 'strict';
ALTER TABLE "CacheRule" ADD COLUMN "staleSeconds" INTEGER NOT NULL DEFAULT 0;
