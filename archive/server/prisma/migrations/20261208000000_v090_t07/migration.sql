-- v0.9.0 T07 增量（F10.22 WAF 访问控制 / F10.27 deviceId 反查配置）
-- 追加式迁移：只 CREATE TABLE / ADD COLUMN，带默认值，不改列不删列，老库可重复执行（IF NOT EXISTS）。

-- WAF 访问控制黑白名单（合并单表：kind=cidr|geo × list=whitelist|blacklist）
CREATE TABLE IF NOT EXISTS "WafAccessRule" (
    "id"        TEXT NOT NULL PRIMARY KEY,
    "list"      TEXT NOT NULL DEFAULT 'blacklist',
    "kind"      TEXT NOT NULL DEFAULT 'cidr',
    "pattern"   TEXT NOT NULL DEFAULT '',
    "country"   TEXT NOT NULL DEFAULT '',
    "region"    TEXT NOT NULL DEFAULT '',
    "method"    TEXT NOT NULL DEFAULT 'drop',
    "note"      TEXT,
    "enabled"   BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE INDEX IF NOT EXISTS "WafAccessRule_enabled_list_idx" ON "WafAccessRule"("enabled", "list");

-- TrafficLog：WAF 命中说明（JSON 文本；白名单放行/管理员豁免/黑名单拦截都记录）
ALTER TABLE "TrafficLog" ADD COLUMN "wafHit" TEXT;

-- AppConfig：WAF 受信管理 IP + deviceId 反查四字段（全部带默认值，存量行为不变）
ALTER TABLE "AppConfig" ADD COLUMN "wafTrustedIps" TEXT NOT NULL DEFAULT '';
ALTER TABLE "AppConfig" ADD COLUMN "deviceLookupEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppConfig" ADD COLUMN "deviceLookupUrl" TEXT NOT NULL DEFAULT '';
ALTER TABLE "AppConfig" ADD COLUMN "deviceLookupParamTemplate" TEXT NOT NULL DEFAULT 'deviceId={deviceId}';
ALTER TABLE "AppConfig" ADD COLUMN "deviceLookupUserFields" TEXT NOT NULL DEFAULT '';
