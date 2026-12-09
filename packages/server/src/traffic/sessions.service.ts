import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Session } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { redactObject } from '../common/redact';
import { persistableDeviceKey } from '../common/identity-sanitize';

/** 最近活跃写库节流：同一设备 60 秒内只写一次 */
const TOUCH_THROTTLE_MS = 60_000;
/** 节流 Map 的清理阈值，防止长期运行后无限增长 */
const TOUCH_PRUNE_AT = 5_000;
/** accountKey 解析失败时的占位值：这类行只是"观测不足"的占位，不允许覆盖已知账号 */
const UNKNOWN_ACCOUNT_KEY = 'unknown';
/** 同一身份历史上可能已被写成多行，收敛时最多看这么多候选 */
const MERGE_CANDIDATES = 5;
/** uid → 真人反查缓存 TTL：身份映射变化不频繁，10 秒内复用，避免每条流量都查库 */
const ACCOUNT_LOOKUP_TTL_MS = 10_000;
/** 反查缓存条目上限，超过则整体清空（简单够用，规模很小） */
const ACCOUNT_LOOKUP_PRUNE_AT = 5_000;

export interface UpsertSessionInput {
  accountKey: string;
  userName?: string | null;
  deviceKey?: string | null;
  /** 客户端 16 位 hex 设备号（非加密，辅助线索；F13） */
  deviceId?: string | null;
  /** 展示用 token：脱敏开启时是 MASK，关闭时是原文 */
  token?: string | null;
  /** v0.11.1：明文 Authorization 令牌（Bearer 已剥离），用于按令牌追踪用户 */
  authToken?: string | null;
  /**
   * 只存令牌哈希、不存原文（头脱敏开启时用）。
   * 追踪仍然有效（按哈希匹配），但库里不出现明文令牌。
   */
  storeTokenHashOnly?: boolean;
  source: 'cli' | 'client';
}

/** 刷新活跃时间用的身份线索：有用户名就用用户名，其余按优先级兜底 */
export interface TouchIdentityInput {
  userName?: string | null;
  accountKey?: string | null;
  deviceKey?: string | null;
  deviceId?: string | null;
}

/**
 * 会话表仅做"观测 / 辅助"：登录响应是唯一事实来源。
 *
 * 关键语义（按使用者要求，F13 收敛）：
 * - 会话只能由登录响应创建：普通业务请求只允许"刷新"已存在的会话，绝不新建；
 * - **用户名是唯一主键**：同一 userName 只有一行，重复登录原地更新（保留 id / createdAt / banned）；
 *   没有用户名时退回 uid（accountKey）做主键，accountKey=unknown 的行只是观测占位；
 * - **加密 deviceKey 不落库**：写入前过 persistableDeviceKey，RSA 密文直接丢弃；
 *   明文设备号（16 位 hex deviceId / 明文 deviceKey）只作辅助线索，用于把无名请求挂到已有会话；
 * - revoke 只改本地 active=false，绝不向厂商发起任何请求；
 * - token 一律落库为掩码 "***"，从不存明文；
 * - banned 是设备/会话的独立状态，登录流程不得清除（只有 BannedService 能解封）。
 */
@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);
  /** 节流 key -> 上次写 lastSeenAt 的时间 */
  private readonly touchedAt = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 登录成功后落一条活跃会话（顶掉同身份旧的 active）。
   *
   * 去重顺序（用户名优先）：
   * 1) 同 userName / 同 accountKey 的其它 active 先下线；
   * 2) userName 已存在 → 原地更新（保留 id / createdAt / banned）；
   * 3) 明文 deviceId / deviceKey 命中 → 原地更新，并把用户名补上（请求先到、登录后到的场景）；
   * 4) accountKey 已存在且没有设备号（CLI 场景）→ 复用该行；
   * 5) 确实没有可复用的行，才新建。
   */
  async upsertActive(input: UpsertSessionInput): Promise<Session> {
    const accountKey = normalizeAccountKey(input.accountKey);
    const userName = normalizeText(input.userName);
    const deviceKey = persistableDeviceKey(input.deviceKey);
    const deviceId = normalizeDeviceId(input.deviceId);
    const now = new Date();
    // v0.11.1：明文令牌 + 哈希。令牌是"当前有效登录"的凭据，
    // 后续普通请求只要带同一个 Authorization 就能归到这一行；
    // getUserStatus 返回 101 时由 clearAuthToken 置空。
    const authToken = normalizeToken(input.authToken);
    const authPatch = authToken
      ? input.storeTokenHashOnly
        ? { authToken: null, tokenHash: hashAuthToken(authToken), tokenSeenAt: now }
        : { authToken, tokenHash: hashAuthToken(authToken), tokenSeenAt: now }
      : {};
    // 唯一主键：用户名优先，没有用户名时退回 uid
    const primary = userName ?? (accountKey !== UNKNOWN_ACCOUNT_KEY ? accountKey : null);

    // 1) 同身份（用户名 / uid）的其它会话先下线；同一设备行留给下面原地更新
    if (userName) {
      await this.prisma.session.updateMany({
        where: { userName, active: true, deletedAt: null, ...(deviceKey ? { NOT: { deviceKey } } : {}) },
        data: { active: false },
      });
    }
    await this.prisma.session.updateMany({
      where: { accountKey, active: true, deletedAt: null, ...(deviceKey ? { NOT: { deviceKey } } : {}) },
      data: { active: false },
    });

    // 2) 用户名已存在 → 原地更新，绝不新增行
    if (userName) {
      const candidates = await this.prisma.session.findMany({
        where: { userName, deletedAt: null },
        orderBy: { lastSeenAt: 'desc' },
        take: MERGE_CANDIDATES,
      });
      const existing =
        candidates.find((row) => row.banned) ??
        candidates.find((row) => row.accountKey === accountKey) ??
        candidates[0] ??
        null;
      if (existing) {
        const stale = candidates.filter((row) => row.id !== existing.id);
        const mergedAccountKey = mergeAccountKey(existing.accountKey, accountKey);
        if (stale.length > 0) await this.dedupeSiblings(`user:${userName}`, stale, mergedAccountKey);
        const session = await this.prisma.session.update({
          where: { id: existing.id },
          data: {
            accountKey: mergedAccountKey,
            userName,
            deviceKey: deviceKey ?? existing.deviceKey ?? null,
            deviceId: deviceId ?? existing.deviceId ?? null,
            token: input.token ?? existing.token ?? null,
            ...authPatch,
            source: input.source,
            active: true,
            // 封禁状态只能由 BannedService 解除，登录不得覆盖
            banned: existing.banned,
            lastSeenAt: now,
          },
        });
        this.logger.log(`会话更新 ${session.userName} / ${deviceId ?? deviceKey ?? '-'} (${input.source})`);
        return session;
      }
    }

    // 3) 明文设备号命中（历史行可能还没用户名）→ 原地更新并补用户名
    if (deviceId || deviceKey) {
      const candidates = await this.prisma.session.findMany({
        where: {
          deletedAt: null,
          OR: [...(deviceId ? [{ deviceId }] : []), ...(deviceKey ? [{ deviceKey }] : [])],
        },
        orderBy: { lastSeenAt: 'desc' },
        take: MERGE_CANDIDATES,
      });
      const existing =
        candidates.find((row) => row.banned) ??
        candidates.find((row) => row.accountKey === accountKey) ??
        candidates[0] ??
        null;
      if (existing) {
        const stale = candidates.filter((row) => row.id !== existing.id);
        const mergedAccountKey = mergeAccountKey(existing.accountKey, accountKey);
        if (stale.length > 0) await this.dedupeSiblings(`device:${deviceId ?? deviceKey}`, stale, mergedAccountKey);
        const session = await this.prisma.session.update({
          where: { id: existing.id },
          data: {
            accountKey: mergedAccountKey,
            userName: userName ?? existing.userName ?? null,
            deviceKey: deviceKey ?? existing.deviceKey ?? null,
            deviceId: deviceId ?? existing.deviceId ?? null,
            token: input.token ?? existing.token ?? null,
            ...authPatch,
            source: input.source,
            active: true,
            banned: existing.banned,
            lastSeenAt: now,
          },
        });
        this.logger.log(
          `会话更新 ${session.userName ?? mergedAccountKey} / ${deviceId ?? deviceKey} (${input.source})`,
        );
        return session;
      }
    }

    // 4) accountKey 已存在但没有设备号（CLI 场景）→ 复用该行
    if (accountKey !== UNKNOWN_ACCOUNT_KEY) {
      const byAccount = await this.prisma.session.findFirst({
        where: { accountKey, deviceKey: null, deviceId: null, deletedAt: null },
        orderBy: { lastSeenAt: 'desc' },
      });
      if (byAccount) {
        const session = await this.prisma.session.update({
          where: { id: byAccount.id },
          data: {
            userName: userName ?? byAccount.userName ?? null,
            token: input.token ?? byAccount.token ?? null,
            ...authPatch,
            source: input.source,
            active: true,
            deviceKey: deviceKey ?? null,
            deviceId: deviceId ?? null,
            lastSeenAt: now,
          },
        });
        this.logger.log(`会话复用 ${userName ?? accountKey} / ${deviceId ?? deviceKey ?? '-'} (${input.source})`);
        return session;
      }
    }

    // 5) 全新会话：accountKey 保留 uid（辅助线索），没有 uid 时才用用户名占位
    const session = await this.prisma.session.create({
      data: {
        accountKey: accountKey !== UNKNOWN_ACCOUNT_KEY ? accountKey : (primary ?? accountKey),
        userName: userName ?? null,
        deviceKey,
        deviceId,
        token: input.token ?? null,
        ...authPatch,
        source: input.source,
        active: true,
        banned: false,
        lastSeenAt: now,
      },
    });
    this.logger.log(`新会话 ${userName ?? accountKey} / ${deviceId ?? deviceKey ?? '-'} (${input.source})`);
    return session;
  }

  /** 按 accountKey 刷新最近活跃（保留旧接口，供 CLI 侧兼容调用；只更新不创建） */
  async touch(accountKey: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { accountKey, active: true, deletedAt: null },
      data: { lastSeenAt: new Date() },
    });
  }

  /**
   * 代理每次看到某身份就刷新 lastSeenAt（F13：用户名优先，设备号兜底）。
   *
   * 只更新、绝不创建：普通业务请求不是会话的来源，会话只能由代理观测到的
   * 登录响应（upsertActive）创建。否则一个只带 device-key 头的策略请求就会
   * 凭空写出一条 accountKey=unknown 的假会话。
   *
   * 节流：同一身份 60 秒内只写一次库（SQLite 单写者，没必要每个请求都写）。
   * 用户名是"已知即补写"，用于补全早期创建时还没解析到用户名的行。
   */
  async touchByIdentity(input: TouchIdentityInput): Promise<void> {
    const userName = normalizeText(input.userName);
    const accountKey = normalizeText(input.accountKey);
    const deviceKey = persistableDeviceKey(input.deviceKey);
    const deviceId = normalizeDeviceId(input.deviceId);
    const ors: Array<Record<string, string>> = [];
    if (userName) ors.push({ userName });
    if (accountKey && accountKey !== UNKNOWN_ACCOUNT_KEY) ors.push({ accountKey });
    if (deviceId) ors.push({ deviceId });
    if (deviceKey) ors.push({ deviceKey });
    if (ors.length === 0) return;

    const throttleKey = userName ?? deviceId ?? deviceKey ?? accountKey ?? '';
    const now = Date.now();
    const last = this.touchedAt.get(throttleKey) ?? 0;
    if (now - last < TOUCH_THROTTLE_MS) return;
    if (this.touchedAt.size > TOUCH_PRUNE_AT) this.touchedAt.clear();
    this.touchedAt.set(throttleKey, now);

    try {
      await this.prisma.session.updateMany({
        where: { OR: ors, deletedAt: null },
        data: {
          lastSeenAt: new Date(now),
          ...(userName ? { userName } : {}),
          ...(deviceId ? { deviceId } : {}),
          ...(deviceKey ? { deviceKey } : {}),
        },
      });
    } catch (e) {
      // 调用方是 fire-and-forget（void），这里必须吞掉异常，否则会变成 unhandled rejection
      this.logger.warn(`刷新会话活跃时间失败 ${throttleKey}: ${String(e)}`);
    }
  }

  /**
   * v0.11.1：按 Authorization 令牌刷新会话。
   *
   * 为什么单独一条路径：客户端的业务请求（策略拉取、日志上报、锁屏轮询）都只带
   * `Authorization: <userToken>`，不带用户名。关掉头脱敏后这个令牌原文可落库，
   * 于是「谁在线」不再只能靠登录响应，普通请求也能把会话续上。
   *
   * 只更新已存在的行，绝不新建：令牌第一次出现时还没有身份信息，
   * 由登录 / getUserStatus 响应负责建档（upsertActive）。
   */
  async touchByAuthToken(token: string | null | undefined, backfillPlaintext = true): Promise<void> {
    const raw = normalizeToken(token);
    if (!raw) return;
    const hash = hashAuthToken(raw);
    const now = Date.now();
    const key = `token:${hash}`;
    const last = this.touchedAt.get(key) ?? 0;
    if (now - last < TOUCH_THROTTLE_MS) return;
    if (this.touchedAt.size > TOUCH_PRUNE_AT) this.touchedAt.clear();
    this.touchedAt.set(key, now);
    try {
      const row = await this.prisma.session.findFirst({
        where: { tokenHash: hash, deletedAt: null },
        orderBy: { lastSeenAt: 'desc' },
      });
      if (!row) return;
      await this.prisma.session.update({
        where: { id: row.id },
        data: {
          lastSeenAt: new Date(now),
          tokenSeenAt: new Date(now),
          active: true,
          // 历史上可能只有哈希（脱敏开着时写的），脱敏关闭时补一次原文
          ...(row.authToken || !backfillPlaintext ? {} : { authToken: raw }),
        },
      });
    } catch (e) {
      this.logger.warn(`按令牌刷新会话失败 ${hash.slice(0, 8)}: ${String(e)}`);
    }
  }

  /**
   * v0.11.1：getUserStatus 判定登录失效（status=101）时清空令牌绑定。
   *
   * 客户端拿到 101 会执行 logoffAccount（清本地 token），服务端做同一件事：
   * 把 authToken / tokenHash / 展示 token 一并置空并置为下线，
   * 之后同一令牌再来请求就匹配不到会话，不会再被当成在线用户。
   */
  async clearAuthToken(token: string | null | undefined, reason: string | null = null): Promise<number> {
    const raw = normalizeToken(token);
    if (!raw) return 0;
    const hash = hashAuthToken(raw);
    try {
      const result = await this.prisma.session.updateMany({
        where: { tokenHash: hash, deletedAt: null },
        data: {
          authToken: null,
          tokenHash: null,
          token: null,
          active: false,
          lastSeenAt: new Date(),
        },
      });
      if (result.count > 0) {
        this.logger.log(
          `登录失效（getUserStatus 101${reason ? `: ${reason}` : ''}），已清空 ${result.count} 条会话令牌`,
        );
      }
      return result.count;
    } catch (e) {
      this.logger.warn(`清空会话令牌失败 ${hash.slice(0, 8)}: ${String(e)}`);
      return 0;
    }
  }

  /** v0.11.1：把令牌绑到指定用户名的会话上（getUserStatus 200 且响应带新 token 时用） */
  async bindAuthToken(userName: string, token: string | null | undefined): Promise<void> {
    const name = normalizeText(userName);
    const raw = normalizeToken(token);
    if (!name || !raw) return;
    try {
      await this.prisma.session.updateMany({
        where: { userName: name, deletedAt: null },
        data: { authToken: raw, tokenHash: hashAuthToken(raw), tokenSeenAt: new Date() },
      });
    } catch (e) {
      this.logger.warn(`绑定会话令牌失败 ${name}: ${String(e)}`);
    }
  }

  /** v0.11.1：按令牌查会话（API / 排障用） */
  findByAuthToken(token: string | null | undefined): Promise<Session | null> {
    const raw = normalizeToken(token);
    if (!raw) return Promise.resolve(null);
    return this.prisma.session.findFirst({
      where: { tokenHash: hashAuthToken(raw), deletedAt: null },
      orderBy: { lastSeenAt: 'desc' },
    });
  }

  /**
   * v0.11.3：按 uid（accountKey）反查真人 userName。
   *
   * 背景：博喻大量业务接口（日志上报 / 锁屏轮询 / userLogoutControl 等）只带 uid，
   * 既无 device_key 也无 Authorization。过去流量行拿不到 userName，前端详情只能显示
   * `uid 520998…`，即使用户早已登录、会话表里存了真人。
   *
   * 这里从持久化会话表按 accountKey 反查，补上真人映射；带 10s 缓存，避免每条流量查库。
   * 只取有 userName 的行，且优先最近活跃的，避免把占位行（accountKey=unknown）当真人。
   */
  private readonly accountLookup = new Map<string, { name: string | null; at: number }>();

  async findUserNameByAccountKey(accountKey: string | null | undefined): Promise<string | null> {
    const key = normalizeText(accountKey);
    if (!key || key === UNKNOWN_ACCOUNT_KEY) return null;
    const cached = this.accountLookup.get(key);
    const now = Date.now();
    if (cached && now - cached.at < ACCOUNT_LOOKUP_TTL_MS) return cached.name;

    let name: string | null = null;
    try {
      const row = await this.prisma.session.findFirst({
        where: { accountKey: key, userName: { not: null }, deletedAt: null },
        orderBy: { lastSeenAt: 'desc' },
        select: { userName: true },
      });
      name = normalizeText(row?.userName) || null;
    } catch (e) {
      this.logger.warn(`按 uid 反查真人失败 ${key.slice(0, 8)}: ${String(e)}`);
      return null; // 查询失败不写缓存，下次重试
    }
    if (this.accountLookup.size > ACCOUNT_LOOKUP_PRUNE_AT) this.accountLookup.clear();
    this.accountLookup.set(key, { name, at: now });
    return name;
  }

  /** 兼容旧调用：只有设备号时按设备号刷新（加密 deviceKey 会被丢弃 → 直接跳过） */
  async touchByDevice(
    deviceKey: string | null | undefined,
    userName?: string | null,
    accountKey?: string | null,
    deviceId?: string | null,
  ): Promise<void> {
    return this.touchByIdentity({ deviceKey, userName, accountKey, deviceId });
  }

  async get(id: string): Promise<Session> {
    const row = await this.prisma.session.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`Session ${id} 不存在`);
    return row;
  }

  /**
   * 收敛同一身份（用户名 / 设备号）下的历史重复行。
   *
   * - 空占位行（accountKey=unknown 且无用户名、无 token）没有任何观测价值，
   *   直接删掉——就是"普通业务请求顺手写出来的假会话"；
   * - 与本行同账号的重复行同样直接删掉（同设备同账号只应有一行）；
   * - 其余重复行（例如换账号登录留下的旧行）保留为历史，但置为下线，
   *   保证"同一设备同一时刻只有一条 active"。
   */
  private async dedupeSiblings(scope: string, stale: Session[], mergedAccountKey: string): Promise<void> {
    const dropIds = stale
      .filter(
        (row) =>
          !row.banned &&
          (row.accountKey === mergedAccountKey ||
            (row.accountKey === UNKNOWN_ACCOUNT_KEY && !row.userName && !row.token)),
      )
      .map((row) => row.id);
    const keepIds = stale.filter((row) => !dropIds.includes(row.id)).map((row) => row.id);

    if (dropIds.length > 0) {
      await this.prisma.session.deleteMany({ where: { id: { in: dropIds } } });
    }
    if (keepIds.length > 0) {
      await this.prisma.session.updateMany({ where: { id: { in: keepIds } }, data: { active: false } });
    }
    this.logger.warn(
      `身份 ${scope} 存在 ${stale.length} 条历史重复会话：删除 ${dropIds.length} 条、下线 ${keepIds.length} 条`,
    );
  }

  async list(limit = 100, offset = 0): Promise<{ items: Session[]; total: number; hasMore: boolean }> {
    // v0.10.0：注销（deletedAt 非空）的会话从列表彻底移除，不再占坑
    const [items, total] = await Promise.all([
      this.prisma.session.findMany({
        where: { deletedAt: null },
        orderBy: [{ active: 'desc' }, { lastSeenAt: 'desc' }],
        take: limit,
        skip: offset,
      }),
      this.prisma.session.count({ where: { deletedAt: null } }),
    ]);
    return { items, total, hasMore: offset + items.length < total };
  }

  /**
   * v0.10.0 注销 = 从列表移除（软删）：写 deletedAt 而非仅 active=false。
   * 软删行不出现在列表，也不会被登录响应 / touch 复活（相关查询均带 deletedAt: null）。
   * 保留数据库行仅为审计追溯，不向厂商发起任何操作。
   */
  async revoke(id: string): Promise<boolean> {
    await this.prisma.session.update({
      where: { id, deletedAt: null },
      data: { active: false, deletedAt: new Date() },
    });
    this.logger.log(`会话已注销并从列表移除（未通知厂商）: ${id}`);
    return true;
  }

  /** 会话级封禁标记（设备级 drop 由 BannedService 负责） */
  async ban(id: string, reason?: string): Promise<Session> {
    return this.prisma.session.update({
      where: { id },
      data: { banned: true, banReason: reason?.trim() ? reason.trim() : null },
    });
  }

  async unban(id: string): Promise<Session> {
    return this.prisma.session.update({ where: { id }, data: { banned: false, banReason: null } });
  }

  /** 批量上限：与规则批量操作一致 */
  static readonly BATCH_LIMIT = 200;

  private checkBatch(ids: string[]): string[] {
    if (!Array.isArray(ids) || ids.length > SessionsService.BATCH_LIMIT) {
      throw new BadRequestException({ status: 400, msg: 'batch_limit_exceeded', data: null });
    }
    return [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  }

  async batchBan(ids: string[], reason?: string): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const why = reason?.trim() ? reason.trim() : null;
    const result = await this.prisma.session.updateMany({
      where: { id: { in: clean } },
      data: { banned: true, banReason: why },
    });
    // 设备黑名单同步由 BannedService 在 resolver 层处理（避免服务互相依赖）
    return result.count;
  }

  async batchUnban(ids: string[]): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const result = await this.prisma.session.updateMany({
      where: { id: { in: clean } },
      data: { banned: false, banReason: null },
    });
    return result.count;
  }

  async moveToGroup(ids: string[], groupId: string | null): Promise<number> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return 0;
    const result = await this.prisma.session.updateMany({
      where: { id: { in: clean } },
      data: { userGroupId: groupId },
    });
    return result.count;
  }

  async exportSessions(ids: string[]): Promise<string> {
    const clean = this.checkBatch(ids);
    const rows = clean.length > 0 ? await this.prisma.session.findMany({ where: { id: { in: clean } } }) : [];
    return JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        sessions: rows.map((row) => redactObject(row)),
      },
      null,
      2,
    );
  }

  /** 供踢人服务使用：按 id 批量取会话 */
  findByIds(ids: string[]): Promise<Session[]> {
    const clean = this.checkBatch(ids);
    if (clean.length === 0) return Promise.resolve([]);
    return this.prisma.session.findMany({ where: { id: { in: clean } } });
  }

  /** 供踢人服务使用：是否存在该 deviceKey 的活跃会话 */
  async hasActiveDevice(deviceKey: string): Promise<boolean> {
    const key = normalizeText(deviceKey);
    if (!key) return false;
    const count = await this.prisma.session.count({ where: { deviceKey: key, active: true, deletedAt: null } });
    return count > 0;
  }
}

/** accountKey 归一：去空白，空值退化为占位账号 */
function normalizeAccountKey(v: string | null | undefined): string {
  const trimmed = normalizeText(v);
  return trimmed ?? UNKNOWN_ACCOUNT_KEY;
}

/** 明文设备号归一：只接受 16 位 hex（客户端 deviceId 格式），其它一律丢弃 */
function normalizeDeviceId(v: string | null | undefined): string | null {
  const t = normalizeText(v);
  if (!t) return null;
  if (!/^[0-9a-f]{16}$/i.test(t)) return null;
  return t.toUpperCase();
}

/** Authorization 令牌归一：去掉 Bearer 前缀与空白 */
function normalizeToken(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.replace(/^Bearer\s+/i, '').trim();
  return trimmed ? trimmed : null;
}

/** 令牌哈希：定长 64 位 hex，按令牌查会话只走这一列 */
function hashAuthToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 去掉首尾空白，空串归一为 null */
function normalizeText(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

/**
 * 合并 accountKey：已有行是真实账号、本次只是占位 "unknown" 时保留原值。
 * 否则一次解析失败的登录观测就会把已知账号改写成 unknown。
 */
function mergeAccountKey(current: string | null | undefined, incoming: string): string {
  const oldOne = normalizeText(current);
  if (incoming === UNKNOWN_ACCOUNT_KEY && oldOne && oldOne !== UNKNOWN_ACCOUNT_KEY) return oldOne;
  return incoming || oldOne || UNKNOWN_ACCOUNT_KEY;
}
