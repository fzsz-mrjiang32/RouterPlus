-- v0.10.0：注销 = 从会话列表移除（软删）。
ALTER TABLE "Session" ADD COLUMN "deletedAt" DATETIME;
CREATE INDEX "Session_deletedAt_idx" ON "Session"("deletedAt");

-- v0.10.0：封禁范围开关，默认只封用户/设备，不连带封 IP。
ALTER TABLE "AppConfig" ADD COLUMN "banScope" TEXT NOT NULL DEFAULT 'user';

-- v0.10.0：站点多端口绑定（JSON 文本，空串=回退旧字段）。
ALTER TABLE "Site" ADD COLUMN "portBindings" TEXT NOT NULL DEFAULT '';
