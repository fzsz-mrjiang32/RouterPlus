-- v2.0.0：使用预览版 Rust engine 作为数据面（默认关闭=仍走 NestJS 内核）
-- 打开后代理请求交给 engine 处理（仅 pass/mock/deny/drop），engine 不可用自动降级回内核
ALTER TABLE "AppConfig" ADD COLUMN "usePreviewEngine" BOOLEAN NOT NULL DEFAULT false;
