-- 规则改写步骤链（ADR 0006 / issue #17）：有序步骤，只对 action=proxy 生效。
ALTER TABLE rules ADD COLUMN rewrite TEXT NOT NULL DEFAULT '[]';
