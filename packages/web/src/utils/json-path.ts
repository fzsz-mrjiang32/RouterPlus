/**
 * JSON 路径操作工具（供 JsonFieldEditor 使用）。
 *
 * 路径口径与 JsonTreeView 一致：根节点为 `data`，子节点用 `.` 连接，
 * 数组下标是十进制数字段（如 `data.list.0.name`）。第一段的 `data` 是
 * 树视图的虚拟根，实际操作时剥掉。
 */

export type PathSeg = string | number;

/** 把 JsonTreeView 的点路径转成操作段（剥掉虚拟根 `data`） */
export function pathToSegments(path: string): PathSeg[] {
  return String(path ?? '')
    .split('.')
    .slice(1)
    .filter((s) => s.length > 0)
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
}

/** 按段读取值；路径不存在返回 undefined */
export function getBySegments(root: unknown, segs: PathSeg[]): unknown {
  let cur: unknown = root;
  for (const seg of segs) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur;
}

function isContainer(value: unknown): value is Record<string | number, unknown> {
  return value !== null && typeof value === 'object';
}

/** 按段写值；返回是否成功（根路径或中间段不是容器时失败） */
export function setBySegments(root: unknown, segs: PathSeg[], value: unknown): boolean {
  if (!segs.length || !isContainer(root)) return false;
  let cur: Record<string | number, unknown> = root as Record<string | number, unknown>;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = cur[segs[i]];
    if (!isContainer(next)) return false;
    cur = next;
  }
  const last = segs[segs.length - 1];
  if (Array.isArray(cur)) {
    if (typeof last !== 'number' || last < 0 || last >= cur.length) return false;
    cur[last] = value;
  } else {
    cur[last] = value;
  }
  return true;
}

/** 按段删除字段/数组元素；返回是否成功 */
export function deleteBySegments(root: unknown, segs: PathSeg[]): boolean {
  if (!segs.length || !isContainer(root)) return false;
  let cur: Record<string | number, unknown> = root as Record<string | number, unknown>;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = cur[segs[i]];
    if (!isContainer(next)) return false;
    cur = next;
  }
  const last = segs[segs.length - 1];
  if (Array.isArray(cur)) {
    if (typeof last !== 'number' || last < 0 || last >= cur.length) return false;
    cur.splice(last, 1);
  } else {
    if (!(last in cur)) return false;
    delete cur[last];
  }
  return true;
}

/**
 * 重命名对象的 key（保持原顺序）；数组元素不支持重命名。
 * 返回是否成功。
 */
export function renameKeyBySegments(root: unknown, segs: PathSeg[], newKey: string): boolean {
  const key = String(newKey ?? '').trim();
  if (!key || !segs.length || !isContainer(root)) return false;
  let cur: Record<string | number, unknown> = root as Record<string | number, unknown>;
  for (let i = 0; i < segs.length - 1; i++) {
    const next = cur[segs[i]];
    if (!isContainer(next)) return false;
    cur = next;
  }
  if (Array.isArray(cur)) return false;
  const last = String(segs[segs.length - 1]);
  if (!(last in cur)) return false;
  if (last === key) return true;
  if (key in cur) return false; // 目标 key 已存在，避免覆盖
  const rebuilt: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cur)) {
    rebuilt[k === last ? key : k] = v;
  }
  // 就地替换内容，保持父级引用不变
  for (const k of Object.keys(cur)) delete cur[k];
  Object.assign(cur, rebuilt);
  return true;
}

/** 给对象/数组容器添加子项；返回是否成功 */
export function addChildBySegments(root: unknown, segs: PathSeg[], key: string, value: unknown): boolean {
  const target = segs.length ? getBySegments(root, segs) : root;
  if (!isContainer(target)) return false;
  if (Array.isArray(target)) {
    target.push(value);
    return true;
  }
  const name = String(key ?? '').trim();
  if (!name || name in target) return false;
  target[name] = value;
  return true;
}

/** 值的类型分类，与 JsonTreeView 的 Kind 一致 */
export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export function kindOf(value: unknown): JsonKind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'string';
}

/** 切换类型时给的默认值，保证切换后仍是合法 JSON */
export function defaultForKind(kind: JsonKind): unknown {
  switch (kind) {
    case 'string':
      return '';
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    case 'array':
      return [];
    case 'object':
    default:
      return {};
  }
}

/** 把用户输入按目标类型解析成值；返回 { ok, value } */
export function parseAsKind(raw: string, kind: JsonKind): { ok: boolean; value: unknown } {
  const text = String(raw ?? '');
  switch (kind) {
    case 'string':
      return { ok: true, value: text };
    case 'number': {
      if (!text.trim()) return { ok: false, value: 0 };
      const num = Number(text);
      return Number.isFinite(num) ? { ok: true, value: num } : { ok: false, value: 0 };
    }
    case 'boolean':
      if (text === 'true' || text === 'false') return { ok: true, value: text === 'true' };
      return { ok: false, value: false };
    case 'null':
      return { ok: true, value: null };
    case 'array':
    case 'object': {
      try {
        const parsed = JSON.parse(text) as unknown;
        const wantArray = kind === 'array';
        return Array.isArray(parsed) === wantArray ? { ok: true, value: parsed } : { ok: false, value: null };
      } catch {
        return { ok: false, value: null };
      }
    }
    default:
      return { ok: false, value: null };
  }
}

/** 展示用的值文本（编辑框初始值） */
export function valueToText(value: unknown, kind: JsonKind): string {
  switch (kind) {
    case 'string':
      return typeof value === 'string' ? value : String(value ?? '');
    case 'number':
    case 'boolean':
      return String(value ?? '');
    case 'null':
      return 'null';
    case 'array':
    case 'object':
      return JSON.stringify(value ?? null, null, 2);
    default:
      return '';
  }
}
