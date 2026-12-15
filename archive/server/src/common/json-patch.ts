/**
 * JSON 点路径覆写工具。
 *
 * 从参考项目（Go MITM 代理 /tmp/boeyu-c-u-proxy/rules.go）翻译而来，
 * 算法语义与 Go 版完全一致：
 *
 *  - applyJsonPatch: 解析 JSON → 逐条 path 应用 → 重新序列化
 *  - jsonSetPath: 点路径遍历设置 / 追加（path+ 后缀 = 追加模式）
 *  - 追加模式：字符串字段逗号分隔去重；数组字段按 packageName/name 去重
 */

/** JSON 对象类型守卫（排除数组和 null） */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 路径中的危险片段：一律拒绝，避免通过 patch 污染原型链 */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 对 JSON 数据应用点路径覆写。
 *
 * patch 格式: `{ "data.strategySoftwareRule.networkMode": 2, "data.flagList+": "1004" }`
 * - 普通路径: 覆写指定字段的值
 * - `path+` 结尾: 追加模式（逗号分隔字符串去重追加 / 数组按 packageName/name 去重追加）
 *
 * @param data   原始响应体 Buffer
 * @param patch  点路径覆写配置
 * @returns      覆写后的 Buffer；若数据非 JSON 或无变化则返回 null
 */
export function applyJsonPatch(data: Buffer, patch: Record<string, unknown>): Buffer | null {
  let root: unknown;
  try {
    root = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }

  const changed = applyObjectPatch(root, patch);
  if (!changed) {
    return null;
  }

  try {
    return Buffer.from(JSON.stringify(root), 'utf8');
  } catch {
    return null;
  }
}

/**
 * 对已解析的 JSON 对象逐条应用点路径覆写（原地修改）。
 * 供响应体改写与请求/响应头 JSON_PATH 模式共用；不负责解析与序列化。
 *
 * @param obj   已解析对象或数组
 * @param patch `{ '点路径': 值 }`
 * @returns 是否至少有一条路径成功修改
 */
export function applyObjectPatch(obj: unknown, patch: Record<string, unknown>): boolean {
  if (!isRecord(obj) && !Array.isArray(obj)) return false;
  let changed = false;
  for (const [path, value] of Object.entries(patch ?? {})) {
    if (FORBIDDEN_SEGMENTS.has(path.split('.')[0].toLowerCase())) continue;
    if (jsonSetPath(obj, path, value)) changed = true;
  }
  return changed;
}

/**
 * 按点路径在 root 中设置或追加值。
 *
 * - 普通路径：覆写指定字段
 * - `path+` 结尾：追加模式（字符串逗号分隔去重 / 数组按 packageName/name 去重）
 * - 路径以 `.` 分隔，支持数组索引（如 `data.0.id`）
 *
 * @returns 是否成功修改
 */
function jsonSetPath(root: unknown, path: string, value: unknown): boolean {
  let appendMode = false;
  let p = path;
  if (p.endsWith('+')) {
    appendMode = true;
    p = p.slice(0, -1);
  }

  const parts = p.split('.');
  if (parts.length === 0 || parts.some((seg) => FORBIDDEN_SEGMENTS.has(seg.toLowerCase()))) {
    return false;
  }

  let cur: unknown = root;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const last = i === parts.length - 1;

    if (!last) {
      if (isRecord(cur)) {
        let next = cur[seg];
        if (next === undefined || next === null) {
          next = {};
          cur[seg] = next;
        }
        cur = next;
      } else if (Array.isArray(cur)) {
        const idx = Number.parseInt(seg, 10);
        if (Number.isNaN(idx) || idx < 0 || idx >= cur.length) {
          return false;
        }
        cur = cur[idx];
      } else {
        return false;
      }
      continue;
    }

    // 最后一段：设置或追加
    if (isRecord(cur)) {
      if (!appendMode) {
        cur[seg] = value;
        return true;
      }
      return jsonAppendMap(cur, seg, value);
    } else if (Array.isArray(cur)) {
      const idx = Number.parseInt(seg, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= cur.length) {
        return false;
      }
      if (appendMode) {
        const result = jsonAppendValue(cur[idx], value);
        if (!result.changed) {
          return false;
        }
        cur[idx] = result.value;
        return true;
      }
      cur[idx] = value;
      return true;
    } else {
      return false;
    }
  }
  return false;
}

/**
 * 在 map 的指定 key 上追加值。
 * - key 缺失或为 null：直接创建
 * - 已有值：调用 {@link jsonAppendValue} 追加
 *
 * @returns 是否成功修改
 */
function jsonAppendMap(node: Record<string, unknown>, key: string, value: unknown): boolean {
  const existing = node[key];
  if (existing === undefined || existing === null) {
    node[key] = value;
    return true;
  }
  const result = jsonAppendValue(existing, value);
  if (!result.changed) {
    return false;
  }
  node[key] = result.value;
  return true;
}

/** jsonAppendValue 的返回结构 */
interface AppendResult {
  value: unknown;
  changed: boolean;
}

/**
 * 将 value 追加到 existing 值上。
 * - existing 是 string：逗号分隔去重追加
 * - existing 是 array：按 elemID 去重追加
 * - 其他类型：不修改
 *
 * @returns 追加后的值和是否变化
 */
function jsonAppendValue(existing: unknown, value: unknown): AppendResult {
  if (typeof existing === 'string') {
    const toks = csvTokens(value);
    if (toks === null || toks.length === 0) {
      return { value: existing, changed: false };
    }
    const have = new Set<string>();
    const out: string[] = [];
    for (const t of splitCSV(existing)) {
      if (!have.has(t)) {
        have.add(t);
        out.push(t);
      }
    }
    let changed = false;
    for (const t of toks) {
      if (t === '' || have.has(t)) {
        continue;
      }
      have.add(t);
      out.push(t);
      changed = true;
    }
    return { value: out.join(','), changed };
  }

  if (Array.isArray(existing)) {
    const have = new Set<string>();
    for (const e of existing) {
      have.add(elemID(e));
    }
    let changed = false;
    for (const e of multi(value)) {
      const id = elemID(e);
      if (id === '' || have.has(id)) {
        continue;
      }
      have.add(id);
      existing.push(e);
      changed = true;
    }
    return { value: existing, changed };
  }

  return { value: existing, changed: false };
}

/**
 * 将逗号分隔字符串拆分为去空、trim 后的 token 数组。
 */
function splitCSV(s: string): string[] {
  const out: string[] = [];
  for (const t of s.split(',')) {
    const trimmed = t.trim();
    if (trimmed !== '') {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * 将 value 转换为 CSV token 数组。
 * - string：splitCSV
 * - array：每个元素必须是 string
 * - number：转为字符串
 * - boolean：转为 "true"/"false"
 * - 其他：返回 null（不可追加）
 */
function csvTokens(value: unknown): string[] | null {
  if (typeof value === 'string') {
    return splitCSV(value);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const e of value) {
      if (typeof e !== 'string') {
        return null;
      }
      out.push(e);
    }
    return out;
  }
  if (typeof value === 'number') {
    return [String(value)];
  }
  if (typeof value === 'boolean') {
    return [String(value)];
  }
  return null;
}

/**
 * 将 value 视为数组返回（单值包装为单元素数组）。
 */
function multi(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  return [value];
}

/**
 * 为数组元素生成去重标识。
 * - 对象：优先用 packageName，其次 name
 * - 其他：JSON 序列化
 */
function elemID(e: unknown): string {
  if (isRecord(e)) {
    const pkg = e['packageName'];
    if (typeof pkg === 'string' && pkg !== '') {
      return 'pkg:' + pkg;
    }
    const name = e['name'];
    if (typeof name === 'string' && name !== '') {
      return 'name:' + name;
    }
  }
  try {
    return JSON.stringify(e);
  } catch {
    return '';
  }
}
