/**
 * OTA 重建数据库时的"保留项迁移"。
 *
 * 背景：用户明确要求 schema 变更时直接重建库、不做增量迁移。
 * 但站点、证书、DNS 账号、身份模块、规则、管理员密码必须活下来，
 * 所以用 sqlite 的通用表复制（按列求交集）完成迁移。
 *
 * 用法：node preserve.js <旧库路径> <新库路径>
 * 必须在含 node_modules 的目录下执行（否则 require('@prisma/client') 会失败）。
 *
 * 列交集 / 保留清单是纯函数，导出给 test/preserve.spec.ts 直接断言。
 */
'use strict';

/** 危险键不参与复制（用户表数据理论上不会有，但防御性过滤） */
function isSafeColumn(name) {
  return !['__proto__', 'constructor', 'prototype'].includes(String(name).toLowerCase());
}

/**
 * 纯函数：旧表列 ∩ 新表列 ∩ 可选白名单。
 * 顺序保持旧表列顺序，重复列去重。
 */
function intersectColumns(oldCols, newCols, opts = {}) {
  const oldList = Array.isArray(oldCols) ? oldCols : [];
  const newSet = new Set(Array.isArray(newCols) ? newCols : []);
  const allowed = Array.isArray(opts.columns) ? new Set(opts.columns) : null;
  const out = [];
  for (const col of oldList) {
    if (typeof col !== 'string' || !isSafeColumn(col)) continue;
    if (!newSet.has(col)) continue;
    if (allowed && !allowed.has(col)) continue;
    if (!out.includes(col)) out.push(col);
  }
  return out;
}

/** 保留表清单（按依赖顺序）；BannedDevice 是真实模型名，不能写成 Banned */
const PRESERVE_TABLES = [
  'AdminUser',
  'IdentityModule',
  'Site',
  'Certificate',
  'DnsAccount',
  'Plugin',
  'Rule',
  'RuleGroup',
  'UserGroup',
  'BannedIp',
  'AppConfig',
  'Session',
  'BannedDevice',
  'AuditLog',
  'TrafficLog',
];

/** 构造迁移计划；AuditLog 只保留最近 30 天 */
function buildPreservePlan(cutoff = Date.now() - 30 * 86400_000) {
  const afterCutoff = (row) => {
    const t = row && row.createdAt instanceof Date ? row.createdAt.getTime() : new Date(row && row.createdAt).getTime();
    return Number.isFinite(t) ? t >= cutoff : true;
  };
  return [
    ['AdminUser', {}],
    ['IdentityModule', {}],
    ['Site', {}],
    ['Certificate', {}],
    ['DnsAccount', {}],
    ['Plugin', {}],
    ['Rule', {}],
    ['RuleGroup', {}],
    ['UserGroup', {}],
    ['BannedIp', {}],
    // 配置完整迁移（含 consolePath/consolePort/otaBaseUrl/otaShareCode 等
    // 全部用户设置）；按列交集自动适配新旧 schema，缺列自动跳过
    ['AppConfig', {}],
    // 会话与封禁名单不能丢：否则升级后所有人重新登录、封禁失效
    ['Session', { chunk: 300 }],
    ['BannedDevice', { chunk: 300 }],
    // 审计日志只留 30 天，避免 OTA 包膨胀
    ['AuditLog', { chunk: 400, quiet: true, filter: afterCutoff }],
    // 流量同样保留最近 30 天
    [
      'TrafficLog',
      {
        chunk: 400,
        quiet: true,
        filter: (row) => {
          const t = row && row.ts instanceof Date ? row.ts.getTime() : new Date(row && row.ts).getTime();
          return Number.isFinite(t) ? t >= cutoff : true;
        },
      },
    ],
  ];
}

module.exports = {
  intersectColumns,
  PRESERVE_TABLES,
  buildPreservePlan,
};

/** CLI 入口：被 import 时不连接数据库、不退出进程 */
if (require.main === module) {
  const { PrismaClient } = require('@prisma/client');
  const [oldPath, newPath] = process.argv.slice(2);
  if (!oldPath || !newPath) {
    console.error('usage: node preserve.js <old.db> <new.db>');
    process.exit(2);
  }

  const mk = (p) => new PrismaClient({ datasources: { db: { url: 'file:' + p } } });
  const oldDb = mk(oldPath);
  const newDb = mk(newPath);

  async function listTables(db) {
    const rows = await db.$queryRawUnsafe(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma%'`,
    );
    return rows.map((r) => r.name);
  }

  async function columns(db, table) {
    const rows = await db.$queryRawUnsafe(`PRAGMA table_info("${table}")`);
    return rows.map((r) => r.name);
  }

  /** 按列交集复制整表；返回实际写入行数 */
  async function copyTable(table, opts = {}) {
    try {
      if (!(await listTables(oldDb)).includes(table)) return 0;
      const use = intersectColumns(await columns(oldDb, table), await columns(newDb, table), opts);
      if (use.length === 0) return 0;

      const select = use.map((c) => `"${c}"`).join(',');
      let rows = await oldDb.$queryRawUnsafe(`SELECT ${select} FROM "${table}"`);
      if (typeof opts.filter === 'function') rows = rows.filter(opts.filter);
      if (rows.length === 0) return 0;

      const placeholders = use.map(() => '?').join(',');
      const sql = `INSERT OR REPLACE INTO "${table}" (${select}) VALUES (${placeholders})`;
      const chunk = opts.chunk ?? 200;
      let n = 0;
      for (let i = 0; i < rows.length; i += chunk) {
        const batch = rows.slice(i, i + chunk).map((row) =>
          newDb
            .$executeRawUnsafe(sql, ...use.map((c) => row[c]))
            .then(() => {
              n++;
            })
            .catch((e) => {
              if (!opts.quiet) console.log(`    skip row in ${table}: ${e.message}`);
            }),
        );
        await Promise.all(batch);
      }
      return n;
    } catch (e) {
      console.log(`    skip table ${table}: ${e.message}`);
      return 0;
    }
  }

  (async () => {
    for (const [table, opts] of buildPreservePlan()) {
      const n = await copyTable(table, opts || {});
      console.log(`    ${table}: ${n} 行`);
    }
    await oldDb.$disconnect();
    await newDb.$disconnect();
    console.log('    preserve done');
  })().catch(async (e) => {
    console.error('    preserve failed: ' + e.message);
    try {
      await oldDb.$disconnect();
      await newDb.$disconnect();
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
}
