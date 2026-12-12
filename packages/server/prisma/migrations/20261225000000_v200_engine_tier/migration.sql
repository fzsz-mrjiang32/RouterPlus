-- v2.0.0-a3：数据面引擎档位（多引擎框架）
ALTER TABLE "AppConfig" ADD COLUMN "engineTier" TEXT NOT NULL DEFAULT 'nest';
