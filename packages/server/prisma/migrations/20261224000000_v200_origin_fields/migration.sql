-- v2.0.0-a3：源站侧真实请求/响应独立记录（与客户端侧不复用）
ALTER TABLE "TrafficLog" ADD COLUMN "origReqHeaders" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "origReqBody" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "origRespHeaders" TEXT;
ALTER TABLE "TrafficLog" ADD COLUMN "origRespBody" TEXT;
