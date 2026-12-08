-- 补齐 schema.prisma 与既有迁移之间的全部差异。
--
-- 背景：init 迁移只建了 7 张表，而 schema.prisma 声明了 18 个模型；
-- 后续功能（站点/证书/身份模块/封禁/审计/管理会话/插件）加的表从未落进迁移文件，
-- 导致 `prisma migrate deploy` 出来的库缺表，进程在 onModuleInit 直接 P2021 退出。
-- 本迁移把「迁移链的终态」对齐到 schema.prisma 当前状态，并顺带加入 OTA 更新源字段。
--
-- 幂等性说明：由 `prisma migrate diff --from-migrations --to-schema-datamodel` 生成，
-- 只会在 apply 一次时执行；SQLite 不支持 IF NOT EXISTS 建表，重复 apply 由迁移表拦掉。

-- CreateTable
CREATE TABLE "Site" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "listenPort" INTEGER NOT NULL DEFAULT 8080,
    "tlsPort" INTEGER NOT NULL DEFAULT 443,
    "protocols" TEXT NOT NULL DEFAULT 'legacy',
    "serverNames" TEXT NOT NULL DEFAULT '',
    "sourcePath" TEXT NOT NULL DEFAULT '',
    "tls" BOOLEAN NOT NULL DEFAULT false,
    "certificateId" TEXT,
    "targetScheme" TEXT NOT NULL DEFAULT 'https',
    "targetHost" TEXT NOT NULL,
    "targetPort" INTEGER NOT NULL DEFAULT 443,
    "targetPath" TEXT NOT NULL DEFAULT '',
    "preserveHost" BOOLEAN NOT NULL DEFAULT false,
    "identityModuleId" TEXT,
    "extraHeaders" TEXT NOT NULL DEFAULT '{}',
    "isConsole" BOOLEAN NOT NULL DEFAULT false,
    "blockExploits" BOOLEAN NOT NULL DEFAULT false,
    "blockWebsocket" BOOLEAN NOT NULL DEFAULT false,
    "http2" BOOLEAN NOT NULL DEFAULT true,
    "cacheEnabled" BOOLEAN NOT NULL DEFAULT false,
    "cacheTtl" INTEGER NOT NULL DEFAULT 60,
    "orderNo" INTEGER NOT NULL DEFAULT 100,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Site_identityModuleId_fkey" FOREIGN KEY ("identityModuleId") REFERENCES "IdentityModule" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Certificate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "domain" TEXT NOT NULL,
    "altNames" TEXT NOT NULL DEFAULT '',
    "provider" TEXT NOT NULL DEFAULT 'letsencrypt',
    "challenge" TEXT NOT NULL DEFAULT 'dns-01',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "certPem" TEXT NOT NULL DEFAULT '',
    "keyPem" TEXT NOT NULL DEFAULT '',
    "expiresAt" DATETIME,
    "lastError" TEXT,
    "dnsAccountId" TEXT,
    "keyType" TEXT NOT NULL DEFAULT 'ec-256',
    "autoRenew" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "DnsAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'cloudflare',
    "apiToken" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL DEFAULT '',
    "autoDns" BOOLEAN NOT NULL DEFAULT true,
    "publicIp" TEXT NOT NULL DEFAULT '',
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "IdentityModule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'none',
    "config" TEXT NOT NULL DEFAULT '{}',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "RuleGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "UserGroup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "BannedIp" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ip" TEXT NOT NULL,
    "reason" TEXT,
    "method" TEXT NOT NULL DEFAULT 'drop',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "action" TEXT NOT NULL,
    "target" TEXT,
    "operator" TEXT NOT NULL,
    "sourceIp" TEXT,
    "detail" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "BannedDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceKey" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AdminSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked" BOOLEAN NOT NULL DEFAULT false,
    "ip" TEXT,
    "userAgent" TEXT,
    "signKey" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "Plugin" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "version" TEXT NOT NULL DEFAULT '1.0.0',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "config" TEXT NOT NULL DEFAULT '{}',
    "note" TEXT,
    "updatedAt" DATETIME NOT NULL
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_AppConfig" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
    "upstreamBase" TEXT NOT NULL,
    "loginExpiredStatus" INTEGER,
    "loginExpiredMessage" TEXT,
    "consolePath" TEXT NOT NULL DEFAULT '/_console',
    "consoleEnabled" BOOLEAN NOT NULL DEFAULT true,
    "consolePort" INTEGER NOT NULL DEFAULT 0,
    "defaultProxy" BOOLEAN NOT NULL DEFAULT true,
    "theme" TEXT NOT NULL DEFAULT 'light',
    "minErrorSamples" INTEGER NOT NULL DEFAULT 20,
    "bannedDefaultMethod" TEXT NOT NULL DEFAULT 'drop',
    "otaBaseUrl" TEXT NOT NULL DEFAULT '',
    "otaShareCode" TEXT NOT NULL DEFAULT '',
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_AppConfig" ("id", "loginExpiredMessage", "loginExpiredStatus", "minErrorSamples", "updatedAt", "upstreamBase") SELECT "id", "loginExpiredMessage", "loginExpiredStatus", "minErrorSamples", "updatedAt", "upstreamBase" FROM "AppConfig";
DROP TABLE "AppConfig";
ALTER TABLE "new_AppConfig" RENAME TO "AppConfig";
CREATE TABLE "new_Rule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "matchMethod" TEXT DEFAULT '*',
    "matchPath" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "mockStatus" INTEGER,
    "mockBody" TEXT,
    "rewritePatch" TEXT,
    "rewriteJsonPatch" TEXT,
    "rewriteReqBody" TEXT,
    "scopeSiteIds" TEXT,
    "delayMs" INTEGER,
    "note" TEXT,
    "rewriteMode" TEXT NOT NULL DEFAULT 'LEGACY',
    "rewriteResHeaders" TEXT NOT NULL DEFAULT '{}',
    "rewriteReqHeaders" TEXT NOT NULL DEFAULT '{}',
    "rewriteSteps" TEXT NOT NULL DEFAULT '[]',
    "rewriteVariables" TEXT NOT NULL DEFAULT '{}',
    "ruleGroupId" TEXT,
    "userGroupScope" TEXT NOT NULL DEFAULT '',
    "dropMode" TEXT NOT NULL DEFAULT 'silent',
    "redirectTo" TEXT,
    "redirectStatus" INTEGER NOT NULL DEFAULT 302,
    "overrideStatus" INTEGER,
    "condition" TEXT NOT NULL DEFAULT '',
    "responseFile" TEXT,
    "responseFileType" TEXT,
    "smartContentType" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_Rule" ("action", "createdAt", "delayMs", "enabled", "id", "matchMethod", "matchPath", "mockBody", "mockStatus", "name", "note", "priority", "rewritePatch", "updatedAt") SELECT "action", "createdAt", "delayMs", "enabled", "id", "matchMethod", "matchPath", "mockBody", "mockStatus", "name", "note", "priority", "rewritePatch", "updatedAt" FROM "Rule";
DROP TABLE "Rule";
ALTER TABLE "new_Rule" RENAME TO "Rule";
CREATE TABLE "new_Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountKey" TEXT NOT NULL,
    "userGroupId" TEXT,
    "userName" TEXT,
    "deviceKey" TEXT,
    "token" TEXT,
    "source" TEXT NOT NULL,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "banned" BOOLEAN NOT NULL DEFAULT false,
    "banReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_Session" ("accountKey", "active", "deviceKey", "id", "lastSeenAt", "source", "token") SELECT "accountKey", "active", "deviceKey", "id", "lastSeenAt", "source", "token" FROM "Session";
DROP TABLE "Session";
ALTER TABLE "new_Session" RENAME TO "Session";
CREATE INDEX "Session_deviceKey_idx" ON "Session"("deviceKey");
CREATE INDEX "Session_active_lastSeenAt_idx" ON "Session"("active", "lastSeenAt");
CREATE TABLE "new_TrafficLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ts" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "query" TEXT,
    "reqHeaders" TEXT NOT NULL,
    "reqBody" TEXT,
    "status" INTEGER NOT NULL,
    "respHeaders" TEXT NOT NULL,
    "respBody" TEXT,
    "durationMs" INTEGER NOT NULL,
    "matchedRuleId" TEXT,
    "upstreamUrl" TEXT,
    "contentType" TEXT,
    "bodyIsBinary" BOOLEAN NOT NULL DEFAULT false,
    "timingRuleMs" INTEGER,
    "timingUpstreamMs" INTEGER,
    "timingBodyMs" INTEGER,
    "reqSize" INTEGER,
    "respSize" INTEGER,
    "errorType" TEXT,
    "errorMessage" TEXT,
    "clientIp" TEXT,
    "upstreamIp" TEXT,
    "upstreamPort" INTEGER,
    "httpVersion" TEXT,
    "tlsVersion" TEXT,
    "timingDnsMs" INTEGER,
    "timingTcpMs" INTEGER,
    "timingTlsMs" INTEGER,
    "timingTtfbMs" INTEGER,
    "timingDownloadMs" INTEGER,
    "reqContentType" TEXT,
    "userName" TEXT,
    "accountKey" TEXT,
    "deviceKey" TEXT,
    "tokenHash" TEXT,
    "kind" TEXT,
    "siteId" TEXT,
    "siteName" TEXT,
    "clientIpGeo" TEXT NOT NULL DEFAULT '',
    "note" TEXT
);
INSERT INTO "new_TrafficLog" ("bodyIsBinary", "contentType", "durationMs", "id", "matchedRuleId", "method", "path", "query", "reqBody", "reqHeaders", "respBody", "respHeaders", "status", "ts", "upstreamUrl") SELECT "bodyIsBinary", "contentType", "durationMs", "id", "matchedRuleId", "method", "path", "query", "reqBody", "reqHeaders", "respBody", "respHeaders", "status", "ts", "upstreamUrl" FROM "TrafficLog";
DROP TABLE "TrafficLog";
ALTER TABLE "new_TrafficLog" RENAME TO "TrafficLog";
CREATE INDEX "TrafficLog_path_ts_idx" ON "TrafficLog"("path", "ts");
CREATE INDEX "TrafficLog_userName_ts_idx" ON "TrafficLog"("userName", "ts");
CREATE INDEX "TrafficLog_kind_ts_idx" ON "TrafficLog"("kind", "ts");
CREATE INDEX "TrafficLog_siteId_ts_idx" ON "TrafficLog"("siteId", "ts");
CREATE INDEX "TrafficLog_note_ts_idx" ON "TrafficLog"("note", "ts");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "Site_listenPort_enabled_idx" ON "Site"("listenPort", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "BannedIp_ip_key" ON "BannedIp"("ip");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BannedDevice_deviceKey_key" ON "BannedDevice"("deviceKey");

