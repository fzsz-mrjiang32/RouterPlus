-- 错误率样本阈值（可配置）
ALTER TABLE "AppConfig" ADD COLUMN "minErrorSamples" INTEGER NOT NULL DEFAULT 20;

-- 网关可声明的额外监听端口
CREATE TABLE "GatewayPort" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "port" INTEGER NOT NULL,
    "tls" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "GatewayPort_port_key" ON "GatewayPort"("port");
