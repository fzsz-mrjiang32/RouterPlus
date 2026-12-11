-- RP++ (RouterPlus++): Pages + Workers + 默认上游文件夹 + 未匹配站点规则
--
-- Pages：可指定文件夹，作为一组静态页面并入路由；站点上游可指向 Page 或文件夹。
-- Workers：自托管轻量脚本运行时，挂载到路径执行 JS。
-- 全部用 SQLite ADD COLUMN / CREATE TABLE，兼容小机器单文件库。

-- AppConfig：弃用 env 默认上游后，默认上游改由「文件夹」承载（可在设置-网络修改）
ALTER TABLE "AppConfig" ADD COLUMN "defaultUpstreamFolder" TEXT NOT NULL DEFAULT '';
-- 未匹配站点规则（JSON 文本），空串=默认转发
ALTER TABLE "AppConfig" ADD COLUMN "unmatchedSiteRule" TEXT NOT NULL DEFAULT '';

-- Site：上游来源类型 url=现有 targetHost/port/path；page=引用 Page；folder=引用 ManagedFolder
ALTER TABLE "Site" ADD COLUMN "upstreamKind" TEXT NOT NULL DEFAULT 'url';
-- 引用 Page.id 或 ManagedFolder.name（按 upstreamKind 解释）；空=沿用 url 模式
ALTER TABLE "Site" ADD COLUMN "upstreamRef" TEXT NOT NULL DEFAULT '';

-- Pages：静态页面集（绑定一个 ManagedFolder）
CREATE TABLE IF NOT EXISTS "Page" (
  "id"        TEXT NOT NULL PRIMARY KEY,
  "name"      TEXT NOT NULL UNIQUE,
  "folderName" TEXT NOT NULL,
  "routePrefix" TEXT NOT NULL DEFAULT '',
  "indexFile" TEXT NOT NULL DEFAULT 'index.html',
  "enabled"   INTEGER NOT NULL DEFAULT 1,
  "note"      TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Workers：自托管脚本
CREATE TABLE IF NOT EXISTS "Worker" (
  "id"        TEXT NOT NULL PRIMARY KEY,
  "name"      TEXT NOT NULL UNIQUE,
  "script"    TEXT NOT NULL DEFAULT '',
  "route"     TEXT NOT NULL DEFAULT '',
  "enabled"   INTEGER NOT NULL DEFAULT 1,
  "execCount" INTEGER NOT NULL DEFAULT 0,
  "lastRunAt" DATETIME,
  "note"      TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "Page_enabled_idx" ON "Page"("enabled");
CREATE INDEX IF NOT EXISTS "Worker_enabled_idx" ON "Worker"("enabled");
