-- CreateTable
CREATE TABLE "Rule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "matchMethod" TEXT,
    "matchPath" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "mockStatus" INTEGER,
    "mockBody" TEXT,
    "rewritePatch" TEXT,
    "delayMs" INTEGER,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "TrafficLog" (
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
    "bodyIsBinary" BOOLEAN NOT NULL DEFAULT false
);

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountKey" TEXT NOT NULL,
    "deviceKey" TEXT,
    "token" TEXT,
    "source" TEXT NOT NULL,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "active" BOOLEAN NOT NULL DEFAULT true
);

-- CreateTable
CREATE TABLE "AdminUser" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "passwordHash" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AppConfig" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'singleton',
    "upstreamBase" TEXT NOT NULL,
    "loginExpiredStatus" INTEGER,
    "loginExpiredMessage" TEXT,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AuthAttempt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ip" TEXT NOT NULL,
    "success" BOOLEAN NOT NULL,
    "ts" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "TrafficLog_path_ts_idx" ON "TrafficLog"("path", "ts");

-- CreateIndex
CREATE INDEX "Session_accountKey_active_idx" ON "Session"("accountKey", "active");

-- CreateIndex
CREATE INDEX "AuthAttempt_ip_ts_idx" ON "AuthAttempt"("ip", "ts");
