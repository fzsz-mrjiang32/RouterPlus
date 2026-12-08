-- F12.3：deviceId 反查协议分发（AppConfig 增 deviceLookupProtocol）。
-- 追加式迁移：只 ADD COLUMN（带默认值），老库与迁移库都能幂等执行。
ALTER TABLE "AppConfig" ADD COLUMN "deviceLookupProtocol" TEXT NOT NULL DEFAULT 'ygk';
