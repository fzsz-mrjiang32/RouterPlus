-- v2.0.0-a14：网关端口入站协议（http | socks5 | transparent）
ALTER TABLE "GatewayPort" ADD COLUMN "protocol" TEXT NOT NULL DEFAULT 'http';
