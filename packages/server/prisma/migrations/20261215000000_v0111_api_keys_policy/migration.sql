-- v0.11.1：API 密钥 + 用户策略 + 按 Authorization 追踪用户
--
-- 三件事：
-- 1) ApiKey：给脚本 / 外部系统（ygk-query）用的机器凭证，库里只存 sha256，明文只在创建时返回一次；
-- 2) UserPolicy：按用户名保存客户端策略 JSON（switch_on/switch_off/ui_off），控制台/API/ygk 共用；
-- 3) Session 增加 authToken/tokenHash/tokenSeenAt：
--    关闭头脱敏后，Authorization 原文可落库，用它把请求归到具体用户；
--    getUserStatus 返回 101（客户端判定登录失效）时把 authToken 置空。
--
-- 说明：SQLite ADD COLUMN 带常量默认值即可，不需要重建表。

-- ---------- 头脱敏开关（默认关闭：authorization 等字段不再变 ***） ----------
ALTER TABLE "AppConfig" ADD COLUMN "maskSensitiveHeaders" BOOLEAN NOT NULL DEFAULT false;

-- ---------- 会话：Authorization 令牌追踪 ----------
ALTER TABLE "Session" ADD COLUMN "authToken" TEXT;
ALTER TABLE "Session" ADD COLUMN "tokenHash" TEXT;
ALTER TABLE "Session" ADD COLUMN "tokenSeenAt" DATETIME;
CREATE INDEX "Session_tokenHash_idx" ON "Session"("tokenHash");

-- ---------- API 密钥 ----------
CREATE TABLE "ApiKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "scopes" TEXT NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "lastUsedAt" DATETIME,
    "expiresAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ApiKey_prefix_key" ON "ApiKey"("prefix");
CREATE UNIQUE INDEX "ApiKey_keyHash_key" ON "ApiKey"("keyHash");
CREATE INDEX "ApiKey_enabled_idx" ON "ApiKey"("enabled");

-- ---------- 用户策略 ----------
CREATE TABLE "UserPolicy" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userName" TEXT NOT NULL,
    "policyJson" TEXT NOT NULL DEFAULT '{}',
    "note" TEXT,
    "updatedBy" TEXT NOT NULL DEFAULT 'console',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "UserPolicy_userName_key" ON "UserPolicy"("userName");
CREATE INDEX "UserPolicy_updatedAt_idx" ON "UserPolicy"("updatedAt");
