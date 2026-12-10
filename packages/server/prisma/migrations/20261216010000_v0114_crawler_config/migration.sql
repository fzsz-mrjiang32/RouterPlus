-- v0.11.4 智能反爬参数（JSON 单列）
--
-- 把权重、阈值、状态码分值、自动封禁参数收敛到一列 JSON：
-- 后续再加参数不必每次改表结构；解析层 normalizeCrawlerOptions 负责兜底与夹紧。
-- 空串 = 使用默认值（4xx 加分、5xx 不计分、自动封禁关闭）。
ALTER TABLE "AppConfig" ADD COLUMN "crawlerConfig" TEXT NOT NULL DEFAULT '';
