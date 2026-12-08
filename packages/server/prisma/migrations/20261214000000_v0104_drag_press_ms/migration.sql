-- v0.10.4 长按拖拽门限可调（移动端排序手感）
--
-- 背景：v0.10.3 把触屏长按门限从 300ms 硬编码下调到 120ms。120ms 对多数手机
-- 手感合适，但小屏 / 高刷屏 / 戴手套场景仍嫌迟滞，大屏平板又容易误触。
-- 与其继续猜一个「全局最优值」，不如把门限做成设置项（40–600ms），
-- 每台设备按自己的手感调一次即可。
--
-- 默认 120ms：与 v0.10.3 行为完全一致，升级后手感不变。
--
-- 说明：SQLite 的 ADD COLUMN 带常量默认值即可，不需要重建表；
-- 这里显式写 ADD COLUMN（而非 prisma migrate diff 给出的 RedefineTables 重建方案），
-- 避免为加一列而搬整张 AppConfig。
ALTER TABLE "AppConfig" ADD COLUMN "dragPressMs" INTEGER NOT NULL DEFAULT 120;

-- 存量行补齐（ADD COLUMN 的 DEFAULT 已覆盖旧行，这里兜一次防御性写）
UPDATE "AppConfig" SET "dragPressMs" = 120 WHERE "dragPressMs" IS NULL;
