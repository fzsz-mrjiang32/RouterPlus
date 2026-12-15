-- RP++ 控件尺寸档位：让「按钮 / 输入框 / 下拉」的统一高度可按人调
-- compact=紧凑(34px) / cozy=标准(38px，默认) / large=宽松(44px)
-- 只被前端读取并写入 html[data-density]，后端不参与任何计算
ALTER TABLE "AppConfig" ADD COLUMN "uiDensity" TEXT NOT NULL DEFAULT 'cozy';
