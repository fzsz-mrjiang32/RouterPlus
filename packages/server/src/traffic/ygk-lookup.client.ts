/**
 * ygk-out queryUserByDeviceKey 协议客户端（F12.3 真对接）。
 *
 * 协议来源：/workspace/deliverables/software-company/ygk-out-query-protocol.md
 * （页面 JS 逆向实锤，2026-12-06）。要点：
 * - POST x-www-form-urlencoded 到 {BASE_URL}user/queryUserByDeviceKey；
 * - body 三个字段（deviceKey / jsonDevice / extraInfo）全部 RSA 加密后 base64；
 * - RSA 1024bit PKCS#1 v1.5（type 02），自定义分块（117 字节/块，k=128）：
 *     单块：u32be(1) + rsaBlock(plain)
 *     多块：u32be(块数) + [每非末块: u32be(128)+rsaBlock(chunk)]
 *           + [末块有余数时: u32be(rem)+rsaBlock(rem)]
 * - deviceId：md5(hw).slice(8,24).toUpperCase()，三分支 hw（S_/M_/A_），
 *   或直接接受外部 did；
 * - 响应 { status: 200, data: { uid, userName, name, organName, token, ... } }：
 *   uid 为主键（accountKey），userName/name 为展示，**token 丢弃不存**。
 *
 * 铁律：只调 query 类接口；失败/超时 ok:false 不 throw；不携带任何凭据头。
 */

import { createHash, createPublicKey, constants, publicEncrypt } from 'node:crypto';

/** ygk-out RSA 公钥（SPKI DER hex；1024bit，写入常量） */
export const YGK_PUBLIC_KEY_SPKI_HEX =
  '30819F300D06092A864886F70D010101050003818D0030818902818100CFD3A487560511C77D20F563D94E63FBAF95454C0AF4D882E1197B7808677FFDB5B7AE107A06D7CCA66A5CC07A57BF93CD0FD15B36D374FCC69DFE696B99F39D13C2A179F80E3339796594C5B25DC9B6508201558389020B3115BC3A2F9E4D1B0F8FC385AA1333958E6326DE884197C4B81A94C49F47CA5E129ACD94896320210203010001';

/**
 * 默认反查端点。
 * 协议文档原写默认 s.mrjiang32.xyz（用户设备绑定域），但 F12.3 沙箱实测（2026-12-06）：
 * s.mrjiang32.xyz 返回 404 "no site configured for this host"（它本身就是一套 lab 代理实例），
 * 厂商源站 s.boeyu.com 对同一请求体返回 200 + 完整用户数据，故默认值回填为实测可达端点；
 * 用户绑定域可用 AppConfig.deviceLookupUrl 覆盖（可配置，实测证据见 ygk-lookup.spec.ts e2e）。
 */
export const DEFAULT_YGK_LOOKUP_URL = 'https://s.boeyu.com/user/queryUserByDeviceKey';

/** 单块明文上限（k=128，PKCS#1 v1.5 type 02 填充占 11 字节 → 117 字节/块） */
export const RSA_BLOCK_PLAIN_BYTES = 117;
/** RSA 密文块长度（1024bit → 128 字节） */
export const RSA_CIPHER_BYTES = 128;

export type YgkDeviceBranch = 'S' | 'M' | 'A';

/** deviceId 生成三分支的来源信息 */
export interface YgkDeviceSource {
  branch: YgkDeviceBranch;
  /** S 分支：设备序列号 */
  serial?: string | null;
  /** M 分支：MAC 地址（冒号分隔，生成时去冒号大写） */
  mac?: string | null;
  /** A 分支：Android ID */
  androidId?: string | null;
}

/** jsonDevice 的 info 结构（协议原文；数值字段 parseInt） */
export interface YgkDeviceInfo {
  device_key: string;
  wifi_mac: string;
  manufacturer: string;
  brand: string;
  model: string;
  version: string;
  serial: string;
  imei: string;
  imei2: string;
  system: string;
  android_id: string;
  screen: number;
  battery: number;
  deviceName: string;
  totalSpace: number;
  usableSpace: number;
}

/** 反查命中的单个绑定用户（uid 为主键；token 丢弃不存） */
export interface YgkLookupUser {
  /** 用户唯一 ID（响应 data.uid，写入 DeviceIdentity.users 的 accountKey） */
  accountKey: string;
  /** 展示名：userName（+ 真实姓名合并为 `userName（name）`） */
  userName: string | null;
  /** 原始真实姓名（响应 data.name） */
  name: string | null;
  /** 组织/班级名（响应 data.organName） */
  organName: string | null;
}

export interface YgkLookupOutcome {
  ok: boolean;
  message: string | null;
  users: YgkLookupUser[];
  /** 本次实际使用的 deviceId（did） */
  deviceId: string;
  /** 请求日志（供 DeviceLookupService.lastRequestLog / 排查） */
  request: { url: string; method: 'POST'; body: string };
}

export type YgkFetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | null; signal?: AbortSignal },
) => Promise<Response>;

const RSA_PUBLIC_KEY = createPublicKey({
  key: Buffer.from(YGK_PUBLIC_KEY_SPKI_HEX, 'hex'),
  format: 'der',
  type: 'spki',
});

/** u32 大端序（协议分块头） */
function u32be(n: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n, 0);
  return buf;
}

/** 单块 RSA 加密：标准 PKCS#1 v1.5 type 02 填充由 publicEncrypt 完成，无需手写 modPow */
function rsaBlock(chunk: Buffer): Buffer {
  return publicEncrypt({ key: RSA_PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING }, chunk);
}

/**
 * 协议分块加密（纯函数，spec 直接覆盖）：
 * - 单块（plain ≤117 字节，did 恒 16 字节 → 单块）：u32be(1) + rsaBlock；
 * - 多块：u32be(块数) + [每非末块: u32be(128)+rsaBlock(chunk)]
 *   + [末块有余数时: u32be(rem)+rsaBlock(rem)]（与逆向文档逐字对齐；
 *   末块恰为整块/无余数时按"非末块"口径，前缀仍为 128）。
 * 返回 base64 文本。
 */
export function ygkEncryptPayload(plain: string): string {
  const buf = Buffer.from(plain, 'utf8');
  if (buf.length <= RSA_BLOCK_PLAIN_BYTES) {
    return Buffer.concat([u32be(1), rsaBlock(buf)]).toString('base64');
  }
  const chunks: Buffer[] = [];
  for (let i = 0; i < buf.length; i += RSA_BLOCK_PLAIN_BYTES) {
    chunks.push(buf.subarray(i, Math.min(i + RSA_BLOCK_PLAIN_BYTES, buf.length)));
  }
  const parts: Buffer[] = [u32be(chunks.length)];
  chunks.forEach((chunk, i) => {
    const isLast = i === chunks.length - 1;
    if (isLast && chunk.length < RSA_BLOCK_PLAIN_BYTES) parts.push(u32be(chunk.length), rsaBlock(chunk));
    else parts.push(u32be(RSA_CIPHER_BYTES), rsaBlock(chunk));
  });
  return Buffer.concat(parts).toString('base64');
}

/**
 * deviceId 生成三分支（协议原文）：
 *   S: hw = 'S_' + serial；M: hw = 'M_' + mac 去冒号大写；A: hw = 'A_' + androidId
 *   did = md5(hw).slice(8, 24).toUpperCase()（16 位十六进制）
 */
export function ygkHwIdentity(src: YgkDeviceSource): string {
  if (src.branch === 'S') return `S_${String(src.serial ?? '').trim()}`;
  if (src.branch === 'M') return `M_${String(src.mac ?? '').replace(/:/g, '').trim().toUpperCase()}`;
  return `A_${String(src.androidId ?? '').trim()}`;
}

export function ygkDeviceId(src: YgkDeviceSource): string {
  return createHash('md5').update(ygkHwIdentity(src)).digest('hex').slice(8, 24).toUpperCase();
}

/**
 * jsonDevice 的 info 结构：服务端只掌握 did，其余字段给协议默认值；
 * 调用方可按需覆盖（数值字段 parseInt 归一）。
 */
export function ygkBuildDeviceInfo(did: string, patch: Partial<YgkDeviceInfo> = {}): YgkDeviceInfo {
  const base: YgkDeviceInfo = {
    device_key: did,
    wifi_mac: '',
    manufacturer: '',
    brand: '',
    model: '',
    version: '',
    serial: '',
    imei: '',
    imei2: '',
    system: '',
    android_id: '',
    screen: 0,
    battery: 0,
    deviceName: '',
    totalSpace: 0,
    usableSpace: 0,
  };
  const merged = { ...base, ...patch };
  // 协议口径：数值字段 parseInt
  for (const key of ['screen', 'battery', 'totalSpace', 'usableSpace'] as const) {
    merged[key] = Number.parseInt(String(merged[key]), 10) || 0;
  }
  return merged;
}

/** 安全取字符串字段：仅 string 且 trim 后非空才返回 */
function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * 响应解析（纯函数，spec 直接覆盖）：
 * - status === 200 且 data 有用户 ID → ok:true，用户 ID 为主键（accountKey）；
 *   F12.3 实测回填：字段名是 userId（协议文档写的 uid 实际不存在），两个名字都认、userId 优先兜 uid；
 * - userName / name 合并为展示名（`userName（name）`），organName 单独透出；
 * - 响应里的 token / userToken 只作展示辅助——**丢弃不存**，绝不进入返回值；
 * - status ≠ 200 / data 为空 / 无用户 ID → ok:false + message（未绑定）。
 */
export function ygkParseLookupResponse(payload: unknown): { ok: boolean; message: string | null; users: YgkLookupUser[] } {
  const envelope = (payload ?? null) as { status?: unknown; data?: unknown } | null;
  if (!envelope || typeof envelope !== 'object' || envelope.status !== 200) {
    return { ok: false, message: `接口返回状态异常（status=${String((envelope as { status?: unknown })?.status ?? '缺失')}）`, users: [] };
  }
  const data = envelope.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, message: '接口未返回绑定用户（data 为空）', users: [] };
  }
  const rec = data as Record<string, unknown>;
  const uid = str(rec.uid) ?? str(rec.userId);
  if (!uid) return { ok: false, message: '接口未返回绑定用户（无 uid/userId）', users: [] };
  const userName = str(rec.userName);
  const name = str(rec.name);
  const organName = str(rec.organName);
  // token / userToken 字段按铁律丢弃（敏感，不进入任何落库/展示结构）
  void rec.token;
  void rec.userToken;
  const display = userName && name && userName !== name ? `${userName}（${name}）` : (userName ?? name);
  return { ok: true, message: null, users: [{ accountKey: uid, userName: display, name, organName }] };
}

export interface YgkLookupOptions {
  /** 直接给定 did（16 位十六进制）；与 device 二选一，deviceId 优先 */
  deviceId?: string | null;
  /** 由服务端从 hw 生成 did 的三分支来源 */
  device?: YgkDeviceSource | null;
  /** 反查端点（AppConfig.deviceLookupUrl）；空/缺省回退 DEFAULT_YGK_LOOKUP_URL */
  endpoint?: string | null;
  /** 超时毫秒，默认 5000 */
  timeoutMs?: number;
  /** 注入 fetch（spec 用 fake）；缺省 globalThis.fetch */
  fetchImpl?: YgkFetchLike;
  /** jsonDevice info 覆盖（可选） */
  infoPatch?: Partial<YgkDeviceInfo>;
}

/**
 * 发起一次 ygk 协议反查。任何失败（参数缺失 / 网络错误 / 超时 / 非 2xx /
 * 非 JSON / 未绑定）都返回 ok:false，绝不 throw。
 */
export async function ygkLookupUserByDeviceKey(options: YgkLookupOptions): Promise<YgkLookupOutcome> {
  const fail = (message: string): YgkLookupOutcome => ({
    ok: false,
    message,
    users: [],
    deviceId: '',
    request: { url: '', method: 'POST', body: '' },
  });

  const did = String(options.deviceId ?? '').trim() || (options.device ? ygkDeviceId(options.device) : '');
  if (!did) return fail('deviceId 不能为空（或 device 来源不足以生成 did）');

  const endpoint = String(options.endpoint ?? '').trim() || DEFAULT_YGK_LOOKUP_URL;
  const info = ygkBuildDeviceInfo(did, options.infoPatch ?? {});
  const params = new URLSearchParams();
  params.set('deviceKey', ygkEncryptPayload(did));
  params.set('jsonDevice', ygkEncryptPayload(JSON.stringify(info)));
  params.set('extraInfo', ygkEncryptPayload('{"location":"","address":""}'));
  const body = params.toString();

  const doFetch = options.fetchImpl ?? fetch;
  const request = { url: endpoint, method: 'POST' as const, body };
  try {
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept-language': 'zh-CN,zh;q=0.8' },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!res.ok) return { ...fail(`反查接口返回 ${res.status}`), request };
    let payload: unknown;
    try {
      payload = await res.json();
    } catch (e) {
      return { ...fail(`反查响应不是合法 JSON: ${String(e)}`), request };
    }
    return { ...ygkParseLookupResponse(payload), deviceId: did, request };
  } catch (e) {
    return { ...fail(`反查请求失败: ${String(e instanceof Error ? e.message : e)}`), request };
  }
}
