-- v2.0.0-a2：站点内部路径统一为 http(s)://host[:port]/path
-- 1) 流量行补 scheme/host，统计不再只能按裸 path 聚合
ALTER TABLE "TrafficLog" ADD COLUMN "scheme" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "host" TEXT;

-- 2) Worker / Page 绑定补 hosts（逗号分隔，支持 *.example.com）
ALTER TABLE "Worker" ADD COLUMN "hosts" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Page" ADD COLUMN "hosts" TEXT NOT NULL DEFAULT '';
