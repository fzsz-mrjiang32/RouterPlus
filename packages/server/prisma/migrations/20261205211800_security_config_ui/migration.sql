-- 把 v0.7.6 新增的三项安全配置从 .env 挪进 AppConfig，支持设置页热改。
-- 有默认值，旧库直接 ALTER 即可，不影响既有数据。
ALTER TABLE "AppConfig" ADD COLUMN "cookieSecure" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppConfig" ADD COLUMN "corsOrigins" TEXT NOT NULL DEFAULT '';
ALTER TABLE "AppConfig" ADD COLUMN "trustedProxies" TEXT NOT NULL DEFAULT '';
