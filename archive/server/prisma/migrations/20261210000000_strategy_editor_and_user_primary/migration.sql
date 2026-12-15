-- F13：策略编辑器 + 身份主键收敛
--
-- 1) StrategyTemplate：getUserStrategy 响应 JSON 的编辑草稿（原稿 + 草稿分离，
--    保证"以原 JSON 为基底重新生成"始终可用）。
-- 2) Session.deviceId：加密 deviceKey 不再落库，改用客户端 16 位 hex 设备号做辅助线索。
-- 3) Session.userName 索引：用户名成为唯一主键后的查询入口。
--
-- 追加式迁移：全部 ADD COLUMN / CREATE TABLE，老库可重复执行。

CREATE TABLE IF NOT EXISTS "StrategyTemplate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'paste',
    "originalJson" TEXT NOT NULL,
    "draftJson" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE INDEX IF NOT EXISTS "StrategyTemplate_updatedAt_idx" ON "StrategyTemplate"("updatedAt");
CREATE INDEX IF NOT EXISTS "StrategyTemplate_name_idx" ON "StrategyTemplate"("name");

ALTER TABLE "Session" ADD COLUMN "deviceId" TEXT;
CREATE INDEX IF NOT EXISTS "Session_deviceId_idx" ON "Session"("deviceId");
CREATE INDEX IF NOT EXISTS "Session_userName_idx" ON "Session"("userName");
