-- v0.11.4 WAF 白名单语义可配置
--
-- 背景：白名单此前只做「豁免」——命中者跳过后续拦截，未命中的请求继续走
-- 黑名单 / IP 封禁 / 规则链。于是配置「只允许中国」后，德国 IP 既不命中白名单、
-- 也不命中黑名单，最终 action=none 放行，用户看到的就是「白名单不生效」。
--
-- 新语义：only=仅允许（名单外一律拦截，默认）；exempt=只豁免（旧行为）。
-- 默认 only 与「白名单」的直觉一致；私网 / 管理员 IP / wafTrustedIps 始终豁免，
-- 不会把运维自己锁在门外。
ALTER TABLE "AppConfig" ADD COLUMN "wafWhitelistMode" TEXT NOT NULL DEFAULT 'only';

UPDATE "AppConfig" SET "wafWhitelistMode" = 'only' WHERE "wafWhitelistMode" IS NULL;
