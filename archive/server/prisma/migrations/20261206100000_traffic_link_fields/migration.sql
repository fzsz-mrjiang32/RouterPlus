-- v0.9.5 任务六：流量链路卡信息补全。
-- listenIp / listenPort   = 本机监听 IP:端口（入站侧，req.socket.localAddress / localPort）
-- egressIp  / egressIpGeo = 本机实际出口 IP 及其归属（代理卡；进程级缓存探测）
-- upstreamIpGeo           = 上游解析 IP 的归属（源站卡；修复曾把上游域名错填进属地的问题）
-- 历史数据新列取默认值（空串 / NULL），展示层按缺失显示「—」，不回填不迁移。
ALTER TABLE "TrafficLog" ADD COLUMN "listenIp" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "listenPort" INTEGER;
ALTER TABLE "TrafficLog" ADD COLUMN "egressIp" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "egressIpGeo" TEXT NOT NULL DEFAULT '';
ALTER TABLE "TrafficLog" ADD COLUMN "upstreamIpGeo" TEXT NOT NULL DEFAULT '';
