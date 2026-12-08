-- v0.9.0 增量：deviceId 身份体系 / 规则透传与统计 / 打码开关 / 入站 TLS 打点。
-- 追加式迁移：只 CREATE TABLE / ADD COLUMN（带默认值），不改列不删列，
-- 老库（db push 建的）与迁移库都能幂等执行。

-- 业务设备身份表（F10.5/F10.9）
CREATE TABLE "DeviceIdentity" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "deviceId" TEXT NOT NULL,
  "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "hitCount" INTEGER NOT NULL DEFAULT 0,
  "ips" TEXT NOT NULL DEFAULT '[]',
  "users" TEXT NOT NULL DEFAULT '[]',
  "lastGeo" TEXT NOT NULL DEFAULT '',
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "DeviceIdentity_deviceId_key" ON "DeviceIdentity"("deviceId");

-- TrafficLog：设备号 / 入站 TLS 打点 / 命中规则 id
ALTER TABLE "TrafficLog" ADD COLUMN "deviceIds" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "timingInboundTlsMs" INTEGER;
ALTER TABLE "TrafficLog" ADD COLUMN "hitRuleIds" TEXT;

-- Rule：透传 URL 模式（F10.17）+ 匹配/执行统计（F10.19）
ALTER TABLE "Rule" ADD COLUMN "passthroughMode" TEXT NOT NULL DEFAULT 'inherit';
ALTER TABLE "Rule" ADD COLUMN "passthroughUrl" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Rule" ADD COLUMN "passthroughPathMode" TEXT NOT NULL DEFAULT 'prefix';
ALTER TABLE "Rule" ADD COLUMN "passthroughPathPrefix" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Rule" ADD COLUMN "matchCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Rule" ADD COLUMN "execCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Rule" ADD COLUMN "lastMatchAt" DATETIME;

-- AppConfig：请求/响应体隐私打码开关（F10.10，默认开）
ALTER TABLE "AppConfig" ADD COLUMN "maskSensitiveBody" BOOLEAN NOT NULL DEFAULT true;

-- RuleGroup：拖拽排序字段（F10.7）
ALTER TABLE "RuleGroup" ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0;
