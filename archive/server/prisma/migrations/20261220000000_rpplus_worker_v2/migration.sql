-- RP++ Workers v2：对齐 mitmproxy 脚本 API + 修复运行时限制
-- KV 持久化：把 worker 的 KV 从进程内存落到 SQLite（重启不丢）
CREATE TABLE IF NOT EXISTS "WorkerKv" (
  "id"        TEXT NOT NULL PRIMARY KEY,
  "workerName" TEXT NOT NULL,
  "key"       TEXT NOT NULL,
  "value"     TEXT NOT NULL,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE("workerName", "key")
);
CREATE INDEX IF NOT EXISTS "WorkerKv_workerName_idx" ON "WorkerKv"("workerName");

-- Worker 可配超时（毫秒，0=用全局默认 2000）
ALTER TABLE "Worker" ADD COLUMN "timeoutMs" INTEGER NOT NULL DEFAULT 0;
