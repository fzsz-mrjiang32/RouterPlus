import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ log: process.env.DEBUG_SQL === '1' ? ['query'] : [] });
  }
  async onModuleInit(): Promise<void> {
    await this.$connect();
    // 性能修复：SQLite 默认 journal_mode=delete + synchronous=FULL 时，
    // 每条流量日志都要 2 次 fsync（本机实测 ~8ms/条，吞吐仅 125/s），
    // 而同步落库又位于代理请求热路径上，等于把整个数据面串行化。
    // WAL + NORMAL 后同样写入 ~0.01ms/条（实测 10 万+/s）。
    // 语义权衡：断电时可能丢失最近一两秒的**流量日志**；配置/规则表写入量极低，
    // 且 WAL 仍保证事务原子性与崩溃一致性。可用 SQLITE_SYNC_FULL=1 恢复最严格模式。
    try {
      const mode = process.env.SQLITE_SYNC_FULL === '1' ? 'FULL' : 'NORMAL';
      await this.$executeRawUnsafe(`PRAGMA journal_mode = WAL;`);
      await this.$executeRawUnsafe(`PRAGMA synchronous = ${mode};`);
      await this.$executeRawUnsafe(`PRAGMA busy_timeout = 5000;`);
    } catch {
      // 非 SQLite（或只读介质）时忽略，不影响启动
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
