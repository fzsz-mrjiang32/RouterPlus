-- v0.10.1 规则路径语义统一：matchPath 一律带前导斜杠
--
-- 背景：v0.10.0 前端在保存前执行 matchPath.replace(/^\/+/, '')，
-- 用户输入 "/"（根目录规则）落库成空串；而匹配层把空串当"通配所有请求"，
-- 于是一条本该只匹配根路径的规则变成全局拦截。
--
-- 1) 空串 → "/"（恢复根路径语义，不再被解释成通配）
UPDATE "Rule" SET "matchPath" = '/' WHERE TRIM(COALESCE("matchPath", '')) = '';

-- 2) 补齐缺失的前导斜杠（协议种子 / 脚本导入 / 旧前端都会写不带斜杠的路径）
--    补齐不改变匹配结果：匹配前 pattern 与请求路径都会 normalizePath
UPDATE "Rule" SET "matchPath" = '/' || "matchPath" WHERE "matchPath" NOT LIKE '/%';
