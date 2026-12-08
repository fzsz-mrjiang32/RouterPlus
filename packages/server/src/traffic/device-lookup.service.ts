import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../config/app-config.service';
import { fromJsonText, toJsonText } from '../common/json-field';
import { DEFAULT_YGK_LOOKUP_URL, ygkLookupUserByDeviceKey, type YgkFetchLike } from './ygk-lookup.client';

/** 单次反查超时（ms）：只发起一次请求，不重试 */
const LOOKUP_TIMEOUT_MS = 5_000;

/**
 * 登录端点黑名单（F10.27 铁律，G.20）：
 * 反查只允许 query 类接口，请求 URL 命中以下特征直接拒绝（buildRequest 内）。
 * 严禁携带/建立任何会话、严禁任何登录动作；mock 登录踢人是既有机制，不在本服务扩展。
 */
const LOGIN_ENDPOINT_PATTERNS: readonly RegExp[] = [
  /login/i,
  /\/auth/i,
  /signin/i,
  /sign-in/i,
  /\/session/i,
  /password/i,
  /token/i,
  /\/register/i,
];

/** 反查协议分发（F12.3）：'ygk'=协议真对接（默认）；'generic'=既有模板逻辑（保留） */
export type DeviceLookupProtocol = 'ygk' | 'generic';

export function normalizeLookupProtocol(raw: unknown): DeviceLookupProtocol {
  return String(raw ?? '').trim().toLowerCase() === 'generic' ? 'generic' : 'ygk';
}

/** URL 是否命中登录端点黑名单（返回命中的 pattern source，未命中返回 null） */
export function matchLoginEndpointPattern(text: string): string | null {
  for (const re of LOGIN_ENDPOINT_PATTERNS) {
    if (re.test(text)) return re.source;
  }
  return null;
}

/** 反查绑定用户单项（预览 / 写入共用；userName 与 accountKey 至少一项有值） */
export interface DeviceLookupUser {
  userName?: string | null;
  /** 用户唯一 ID（ygk 协议 = data.uid，uid 为主键） */
  accountKey?: string | null;
  /** 真实姓名（ygk data.name，展示字段） */
  name?: string | null;
  /** 组织/班级名（ygk data.organName，展示字段） */
  organName?: string | null;
}

export interface DeviceLookupResult {
  ok: boolean;
  message: string | null;
  users: DeviceLookupUser[];
}

/** 内置请求日志（spec 断言"请求日志无登录调用"用） */
export interface LookupRequestLog {
  url: string;
  method: string;
  body: string | null;
}

/** 字段映射配置（deviceLookupUserFields JSON） */
interface UserFieldMapping {
  /** 用户数组的点路径，如 data.list；空 = 根对象/根数组 */
  usersPath?: string;
  /** 用户名字段名 */
  userName?: string;
  /** 账号键字段名 */
  accountKey?: string;
}

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string | null; signal?: AbortSignal }) => Promise<Response>;

/**
 * deviceId 反查绑定用户服务（F10.27，骨架先行、字段映射可配置）。
 *
 * 协议铁律（写入注释 + spec 断言）：
 * - 仅发起一次 query 类请求（GET/POST 由模板形态决定：含 `{deviceId}` 且模板以 JSON 形态给出时走 POST，否则 GET）；
 * - URL 命中登录端点黑名单直接拒绝；
 * - 不带 Cookie / Authorization 等任何凭据头；
 * - 失败 / 超时 / 非 2xx / 解析异常一律返回 {ok:false, message}，绝不 throw。
 */
@Injectable()
export class DeviceLookupService {
  private readonly logger = new Logger(DeviceLookupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
  ) {}

  /** 最近的请求日志（仅内存保留一条，供 spec / 排查断言） */
  lastRequestLog: LookupRequestLog | null = null;

  /**
   * 构造反查请求（纯函数，便于单测黑名单断言）。
   * GET：模板作为 query 片段拼到 URL；POST：模板替换 {deviceId} 后作 JSON body。
   * @throws Error URL 非法 / 命中登录黑名单
   */
  buildRequest(
    cfg: { deviceLookupUrl: string; deviceLookupParamTemplate: string },
    deviceId: string,
  ): { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body: string | null } {
    const base = String(cfg.deviceLookupUrl ?? '').trim();
    if (!base) throw new Error('未配置反查接口地址');
    let url: URL;
    try {
      url = new URL(base);
    } catch {
      throw new Error('反查接口地址不是合法 URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('反查接口只支持 http / https');
    }
    const template = String(cfg.deviceLookupParamTemplate ?? 'deviceId={deviceId}').trim();
    const substituted = template.replaceAll('{deviceId}', encodeURIComponent(deviceId));

    // 登录端点黑名单：URL（含 query）与模板替换后的路径/参数都不得命中登录特征
    const wholeText = `${url.href} ${substituted}`;
    for (const re of LOGIN_ENDPOINT_PATTERNS) {
      if (re.test(wholeText)) {
        throw new Error(`反查接口命中登录端点黑名单（${re.source}），已拒绝：仅允许 query 类接口`);
      }
    }

    // POST 判定：模板显式声明 JSON 形态（以 '{' 开头）时走 POST body；其余走 GET query
    if (template.startsWith('{')) {
      return {
        url: url.toString(),
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: substituted,
      };
    }
    const q = substituted.startsWith('?') ? substituted.slice(1) : substituted;
    const merged = new URL(url.toString());
    merged.search = merged.search ? `${merged.search.replace(/^\?/, '')}&${q}` : q;
    return { url: merged.toString(), method: 'GET', headers: {}, body: null };
  }

  /**
   * 反查入口：按 AppConfig.deviceLookupProtocol 分发（F12.3）。
   * - 'ygk'（默认）：ygk-out 协议真对接（RSA 加密三字段 POST）；
   * - 'generic'：既有模板逻辑（GET/JSON 模板 + 字段映射），保留不破坏。
   * 任何失败都返回 {ok:false,...}，不 throw（不在代理热路径上，天然不影响转发）。
   */
  async lookup(deviceId: string, fetchImpl: FetchLike = fetch): Promise<DeviceLookupResult> {
    const empty: DeviceLookupResult = { ok: false, message: null, users: [] };
    const key = String(deviceId ?? '').trim();
    if (!key) return { ...empty, message: 'deviceId 不能为空' };
    let cfg;
    try {
      cfg = await this.appConfig.get();
    } catch (e) {
      return { ...empty, message: `读取配置失败: ${String(e)}` };
    }
    if (!cfg.deviceLookupEnabled) return { ...empty, message: '反查接口未启用' };

    if (normalizeLookupProtocol(cfg.deviceLookupProtocol) === 'ygk') {
      return this.lookupViaYgk(key, cfg, fetchImpl as YgkFetchLike);
    }

    let req: { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body: string | null };
    try {
      req = this.buildRequest(cfg, key);
    } catch (e) {
      return { ...empty, message: String(e instanceof Error ? e.message : e) };
    }
    this.lastRequestLog = { url: req.url, method: req.method, body: req.body };

    let res: Response;
    try {
      res = await fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
    } catch (e) {
      return { ...empty, message: `反查请求失败: ${String(e instanceof Error ? e.message : e)}` };
    }
    if (!res.ok) {
      return { ...empty, message: `反查接口返回 ${res.status}` };
    }
    let payload: unknown;
    try {
      payload = await res.json();
    } catch (e) {
      return { ...empty, message: `反查响应不是合法 JSON: ${String(e)}` };
    }
    const mapping = fromJsonText<UserFieldMapping>(cfg.deviceLookupUserFields, {});
    const users = this.mapUsers(payload, mapping);
    if (users.length === 0) {
      return { ok: true, message: '接口未返回绑定用户', users: [] };
    }
    return { ok: true, message: null, users };
  }

  /**
   * v0.9.6 自动身份归集专用入口。
   *
   * 与 UI 手动预览 lookup() 的区别：手动预览受 deviceLookupEnabled 总开关约束；
   * 自动反查是流量落库链路的一部分（16 位 hex deviceId → 真人），
   * 因此总是走 ygk query 协议，但仍严格遵守：
   *   - 仅 query 接口 + 登录端点黑名单校验（lookupViaYgk 内做）；
   *   - 5s 超时、失败 ok:false 不 throw；
   *   - 不携带任何凭据头；响应 token 丢弃不存。
   * 运维可用 AUTO_DEVICE_LOOKUP_DISABLED=1 全局关闭自动反查（不影响手动预览）。
   */
  async lookupAuto(deviceId: string, fetchImpl: YgkFetchLike = fetch): Promise<DeviceLookupResult> {
    const empty: DeviceLookupResult = { ok: false, message: null, users: [] };
    const key = String(deviceId ?? '').trim();
    if (!key) return { ...empty, message: 'deviceId 不能为空' };
    const flag = String(process.env.AUTO_DEVICE_LOOKUP_DISABLED ?? '').trim().toLowerCase();
    if (flag === '1' || flag === 'true' || flag === 'yes') {
      return { ...empty, message: '自动反查已通过 AUTO_DEVICE_LOOKUP_DISABLED 关闭' };
    }
    let endpoint = '';
    try {
      const cfg = await this.appConfig.get();
      endpoint = String(cfg.deviceLookupUrl ?? '').trim();
    } catch {
      // 配置读取失败不阻断身份归集：端点回退 DEFAULT_YGK_LOOKUP_URL
    }
    return this.lookupViaYgk(key, { deviceLookupUrl: endpoint }, fetchImpl);
  }

  /**
   * ygk 协议反查（F12.3）：端点缺省回退 DEFAULT_YGK_LOOKUP_URL；
   * 登录黑名单照查（铁律，/token/i 是对 URL 检查，queryUserByDeviceKey 不命中）。
   */
  async lookupViaYgk(
    deviceId: string,
    cfg: { deviceLookupUrl?: string },
    fetchImpl: YgkFetchLike,
  ): Promise<DeviceLookupResult> {
    const empty: DeviceLookupResult = { ok: false, message: null, users: [] };
    const endpoint = String(cfg.deviceLookupUrl ?? '').trim() || DEFAULT_YGK_LOOKUP_URL;
    try {
      this.assertYgkEndpoint(endpoint);
    } catch (e) {
      return { ...empty, message: String(e instanceof Error ? e.message : e) };
    }
    const outcome = await ygkLookupUserByDeviceKey({ deviceId, endpoint, fetchImpl });
    this.lastRequestLog = { url: outcome.request.url, method: outcome.request.method, body: outcome.request.body };
    if (!outcome.ok) return { ok: false, message: outcome.message, users: [] };
    // uid 为主键（accountKey），userName/name/organName 为展示字段；token 已在解析层丢弃
    return {
      ok: true,
      message: null,
      users: outcome.users.map((u) => ({
        accountKey: u.accountKey,
        userName: u.userName,
        name: u.name,
        organName: u.organName,
      })),
    };
  }

  /** 校验反查端点：合法 http(s) URL + 登录端点黑名单（ygk/generic 共用铁律） */
  private assertYgkEndpoint(endpoint: string): void {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error('反查接口地址不是合法 URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('反查接口只支持 http / https');
    }
    const hit = matchLoginEndpointPattern(url.href);
    if (hit) {
      throw new Error(`反查接口命中登录端点黑名单（${hit}），已拒绝：仅允许 query 类接口`);
    }
  }

  /** 按 mapping（或约定默认路径）解析用户数组 */
  mapUsers(payload: unknown, mapping: UserFieldMapping): DeviceLookupUser[] {
    try {
      const usersPath = typeof mapping.usersPath === 'string' && mapping.usersPath.trim() ? mapping.usersPath.trim() : 'data';
      let rawList = this.resolvePath(payload, usersPath);
      // 约定默认路径兜底：解析结果是对象（如 {list:[...]}）时取第一个数组型属性
      if (!Array.isArray(rawList) && rawList && typeof rawList === 'object') {
        for (const value of Object.values(rawList as Record<string, unknown>)) {
          if (Array.isArray(value)) {
            rawList = value;
            break;
          }
        }
      }
      const list = Array.isArray(rawList) ? rawList : [];
      const out: DeviceLookupUser[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const userNameKey = typeof mapping.userName === 'string' && mapping.userName ? mapping.userName : 'userName';
        const accountKeyKey = typeof mapping.accountKey === 'string' && mapping.accountKey ? mapping.accountKey : 'accountKey';
        const userName = typeof rec[userNameKey] === 'string' ? (rec[userNameKey] as string) : null;
        const accountKey = typeof rec[accountKeyKey] === 'string' ? (rec[accountKeyKey] as string) : null;
        if (!userName && !accountKey) continue;
        out.push({ userName, accountKey });
        if (out.length >= 20) break; // 与 DeviceIdentity.users 上限对齐
      }
      return out;
    } catch (e) {
      this.logger.warn(`反查响应解析失败: ${String(e)}`);
      return [];
    }
  }

  /** 点路径取值：a.b.c；任一段缺失返回 undefined，不 throw */
  private resolvePath(payload: unknown, path: string): unknown {
    let cur: unknown = payload;
    for (const seg of path.split('.')) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
    return cur;
  }

  /**
   * 一键写入 DeviceIdentity.users（F10.27）：合并去重（accountKey 为键），上限 20，
   * 新绑定标记 source:'lookup'；行不存在时创建。失败返回 ok:false 不 throw。
   * 仅在 GraphQL resolver（traffic.resolver）中调用并写审计 device.bindUsers。
   */
  async bindUsers(
    deviceId: string,
    users: DeviceLookupUser[],
  ): Promise<{ ok: boolean; message: string | null; deviceId: string | null }> {
    const key = String(deviceId ?? '').trim();
    if (!key) return { ok: false, message: 'deviceId 不能为空', deviceId: null };
    const incoming = (users ?? [])
      .filter((u) => u && (u.userName || u.accountKey))
      .map((u) => ({
        userName: u.userName ?? null,
        accountKey: u.accountKey ?? null,
        name: u.name ?? null,
        organName: u.organName ?? null,
      }))
      .slice(0, 20);
    if (incoming.length === 0) return { ok: false, message: '没有可写入的绑定用户', deviceId: null };
    try {
      const existing = await this.prisma.deviceIdentity.findUnique({ where: { deviceId: key } });
      const now = new Date().toISOString();
      if (!existing) {
        await this.prisma.deviceIdentity.create({
          data: {
            deviceId: key,
            hitCount: 0,
            ips: toJsonText([]),
            users: toJsonText(incoming.map((u) => ({ ...u, deviceKey: null, source: 'lookup', firstAt: now, lastAt: now }))),
          },
        });
        return { ok: true, message: null, deviceId: key };
      }
      const current = fromJsonText<Array<{ accountKey?: string | null; userName?: string | null; deviceKey?: string | null; name?: string | null; organName?: string | null; firstAt?: string; lastAt?: string; source?: string }>>(
        existing.users,
        [],
      );
      const merged = [...current];
      for (const u of incoming) {
        const idx = merged.findIndex((m) => m.accountKey && m.accountKey === u.accountKey);
        if (idx >= 0) {
          merged[idx] = {
            ...merged[idx],
            userName: u.userName ?? merged[idx].userName ?? null,
            name: u.name ?? merged[idx].name ?? null,
            organName: u.organName ?? merged[idx].organName ?? null,
            lastAt: now,
          };
        } else {
          merged.push({ accountKey: u.accountKey ?? null, userName: u.userName ?? null, deviceKey: null, name: u.name ?? null, organName: u.organName ?? null, firstAt: now, lastAt: now, source: 'lookup' });
        }
      }
      // 按 lastAt 新→旧排序 + 上限 20 FIFO（与 DeviceIdentityService.mergeUsers 同口径）
      merged.sort((a, b) => ((a.lastAt ?? '') < (b.lastAt ?? '') ? 1 : (a.lastAt ?? '') > (b.lastAt ?? '') ? -1 : 0));
      const capped = merged.slice(0, 20);
      await this.prisma.deviceIdentity.update({ where: { deviceId: key }, data: { users: toJsonText(capped) } });
      return { ok: true, message: null, deviceId: key };
    } catch (e) {
      this.logger.warn(`bindUsers 失败(${key}): ${String(e)}`);
      return { ok: false, message: `写入绑定失败: ${String(e instanceof Error ? e.message : e)}`, deviceId: null };
    }
  }
}
