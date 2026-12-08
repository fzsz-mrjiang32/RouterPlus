-- 打断 #3 / T02b：IP 身份页批量管理。
-- 新增一张轻量表同时承载「批量标记/备注」与「白名单（可信放行）」，
-- 不改既有 BannedIp 表结构，旧库可直接追加执行。

CREATE TABLE "IpMeta" (
  "ip" TEXT NOT NULL PRIMARY KEY,
  "tag" TEXT,
  "whitelisted" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
