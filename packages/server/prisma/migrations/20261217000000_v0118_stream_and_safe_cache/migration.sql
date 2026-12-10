-- v0.11.8：连接复用标记 + 流量表 ts 单列索引
--
-- 1) connectionReused：上游 keep-alive 复用时 dns/tcp/tls 三列为 0，
--    加一列显式标记，前端显示「复用连接」而不是三个 0。
-- 2) @@index([ts])：默认流量视图是「全部时间 + ts 倒序」，
--    原有复合索引都以 ts 为第二列，无法服务该排序，导致全表扫描 + 排序。

ALTER TABLE "TrafficLog" ADD COLUMN "connectionReused" BOOLEAN;

CREATE INDEX "TrafficLog_ts_idx" ON "TrafficLog"("ts");
