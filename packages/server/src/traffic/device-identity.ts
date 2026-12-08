/**
 * 业务设备号（deviceId）提取 —— 纯函数，无 IO，单测直接覆盖。
 *
 * 提取来源（F10.5）：
 *   1. URL 查询参数（queryParams 已在 proxy.middleware 解析完成）
 *   2. x-www-form-urlencoded 请求体
 *   3. JSON 请求体（只递归两层，防大对象拖慢热路径）
 *
 * 命名清单：常量数组（Q6 拍板不做设置页配置项），键名小写化后匹配：
 *   - === 'deviceid' / startsWith('deviceid')（覆盖 deviceIdXxx）
 *   - endsWith('deviceid')（覆盖 xxxDeviceId）
 *   - === 'device_id' / === 'device-id'
 *
 * 铁律：全程 try/catch 不 throw，任何解析失败返回空数组，转发不受影响。
 */

/** deviceId 键名匹配清单（小写后比对）；改清单只动这里 + spec */
export const DEVICE_ID_KEY_PATTERNS: readonly string[] = [
  'deviceid',
  'device_id',
  'device-id',
  // v0.9.6：客户端 APK（com.boeyu.honor.launcher）实际字段
  'boeyudeviceid',
  'boeyu_device_id',
  'boeyusharedeviceid',
  'boeyu_share_device_id',
  'sharedeviceid',
  'share_device_id',
];

/** 值字符白名单：防把整段 JSON 串当 deviceId */
const DEVICE_ID_VALUE_RE = /^[A-Za-z0-9._:-]+$/;
/** 值长度上下限 */
const MIN_VALUE_LEN = 4;
const MAX_VALUE_LEN = 128;
/** 单请求最多提取数量（防异常注入撑爆表） */
export const MAX_DEVICE_IDS_PER_REQUEST = 5;
/** JSON 体递归深度 */
const MAX_JSON_DEPTH = 2;

/** 键名是否命中 deviceId 命名清单（大小写不敏感） */
export function isDeviceIdKey(rawKey: string): boolean {
  const key = String(rawKey ?? '').trim().toLowerCase();
  if (!key) return false;
  if (
    key === 'deviceid' ||
    key.startsWith('deviceid') ||
    key.endsWith('deviceid') ||
    key === 'device_id' ||
    key === 'device-id'
  ) {
    return true;
  }
  // 客户端变体：大小写 / 下划线 / 连字符混写（boeyu_device_id / BOEYU-DEVICE-ID ...）
  const normalized = key.replace(/[\s_-]/g, '');
  return DEVICE_ID_KEY_PATTERNS.some((pattern) => pattern.replace(/[\s_-]/g, '') === normalized);
}

/** 值校验：非空、长度 4~128、仅白名单字符 */
export function isValidDeviceIdValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length < MIN_VALUE_LEN || v.length > MAX_VALUE_LEN) return false;
  return DEVICE_ID_VALUE_RE.test(v);
}

export interface ExtractDeviceIdsInput {
  /** 已解析的 URL 查询参数（键 → 值或数组） */
  query?: Record<string, string | string[]> | null;
  /** 请求体原文（未解码 Buffer 场景由调用方先 toString('utf8')） */
  reqBodyText?: string | null;
  /** 请求 Content-Type */
  reqContentType?: string | null;
}

/**
 * 从 query / form / JSON 请求体中提取 deviceId。
 * 任何异常（畸形 form 体、非法 JSON、深嵌套）都吞掉返回已提取部分，
 * 绝不向调用方抛错（代理热路径纪律）。
 */
export function extractDeviceIds(input: ExtractDeviceIdsInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  try {
    // 1. URL 查询参数
    const query = input.query ?? {};
    for (const [key, value] of Object.entries(query)) {
      if (!isDeviceIdKey(key)) continue;
      const candidates = Array.isArray(value) ? value : [value];
      for (const v of candidates) {
        pushIfValid(out, seen, v);
        if (out.length >= MAX_DEVICE_IDS_PER_REQUEST) return out;
      }
    }

    const ct = String(input.reqContentType ?? '').toLowerCase();
    const bodyText = typeof input.reqBodyText === 'string' ? input.reqBodyText : '';
    if (!bodyText) return out;

    // 2. x-www-form-urlencoded 请求体
    if (ct.includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(bodyText);
      for (const [key, value] of params.entries()) {
        if (!isDeviceIdKey(key)) continue;
        pushIfValid(out, seen, value);
        if (out.length >= MAX_DEVICE_IDS_PER_REQUEST) return out;
      }
      return out;
    }

    // 3. JSON 请求体（只递归两层）
    if (ct.includes('json')) {
      collectFromJson(JSON.parse(bodyText) as unknown, out, seen, 1);
    }
  } catch {
    // 畸形体 / 非 JSON / 任何异常：返回已提取部分，不打断转发
  }
  return out;
}

function pushIfValid(out: string[], seen: Set<string>, value: unknown): void {
  if (!isValidDeviceIdValue(value)) return;
  const v = value.trim();
  if (seen.has(v)) return;
  seen.add(v);
  out.push(v);
}

/** JSON 对象两层内的字符串字段值提取（键名命中清单才收） */
function collectFromJson(node: unknown, out: string[], seen: Set<string>, depth: number): void {
  if (out.length >= MAX_DEVICE_IDS_PER_REQUEST || depth > MAX_JSON_DEPTH) return;
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (isDeviceIdKey(key)) {
      pushIfValid(out, seen, value);
      if (out.length >= MAX_DEVICE_IDS_PER_REQUEST) return;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      collectFromJson(value, out, seen, depth + 1);
    }
  }
}
