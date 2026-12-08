-- 扩展既有 RuleGroup（RuleGroup 表已存在，不新建）。
-- 三列全部带默认值，旧库可直接 ALTER，无需回填数据。

ALTER TABLE "RuleGroup" ADD COLUMN "description" TEXT NOT NULL DEFAULT '';
ALTER TABLE "RuleGroup" ADD COLUMN "color" TEXT NOT NULL DEFAULT '';
ALTER TABLE "RuleGroup" ADD COLUMN "defaultParams" TEXT NOT NULL DEFAULT '{}';
