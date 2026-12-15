-- v2.0.0-a14：集群 master/slave 一期（注册 + 全量快照 + 心跳 + 状态汇总 + 离线只读）

CREATE TABLE "ClusterNode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "nodeId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'slave',
    "tokenHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'offline',
    "configVersion" INTEGER NOT NULL DEFAULT 0,
    "lastSeenAt" DATETIME,
    "lastError" TEXT,
    "version" TEXT,
    "versionCode" INTEGER,
    "listenAddr" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "ClusterNode_nodeId_key" ON "ClusterNode"("nodeId");
CREATE INDEX "ClusterNode_status_idx" ON "ClusterNode"("status");

CREATE TABLE "ClusterState" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "value" TEXT NOT NULL
);

-- 配置版本计数器从 0 开始
INSERT INTO "ClusterState" ("key", "value") VALUES ('configVersion', '0');
