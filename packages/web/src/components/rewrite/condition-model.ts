/**
 * 规则条件 DSL 的前端模型（纯函数）。
 *
 * 职责：把「可视化行」与后端 CondNode 互转。
 * - 后端结构：{op:'pred',field,cmp,value,flags} / {op:'and'|'or',children:[...]}
 * - 前端结构：根组 + 最多一层嵌套组，组内是一串 leaf 行
 *
 * 为什么限制两层：条件编辑器是给运维快速拼条件用的，三层以上嵌套在弹窗里
 * 已无法阅读；超出范围的已有条件会自动回退到 JSON 模式，不丢配置。
 */

/** 组内行间关系 */
export type CondLogic = 'and' | 'or';

/** 一行条件（UI 态） */
export interface CondLeafState {
  id: number;
  /** 根字段，如 status / header / reqHeader / query */
  root: string;
  /** 点号根字段的子键（root 为 header 时填 user-agent） */
  sub: string;
  /** 比较符，取值见 CMP_VALUES */
  cmp: string;
  /** 值的文本形式，提交时按 cmp 还原成数组 / 数字 / 布尔 */
  value: string;
}

/** 一个条件组（UI 态）：根组允许 groups 嵌套一层 */
export interface CondGroupState {
  id: number;
  logic: CondLogic;
  leaves: CondLeafState[];
  groups: CondGroupState[];
}

let idSeq = 0;

/** 自增 id：仅用于列表 key，不参与序列化 */
export function nextId(): number {
  idSeq += 1;
  return idSeq;
}

/** 不需要子键的根字段 */
export const PLAIN_ROOTS: readonly string[] = ['status', 'method', 'path', 'body', 'reqBody', 'clientIp'];
/** 必须带子键的根字段 */
export const DOTTED_ROOTS: readonly string[] = ['query', 'header', 'reqHeader', 'user', 'var'];

/** 比较符（顺序即下拉顺序） */
export const CMP_VALUES: readonly string[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'startsWith',
  'endsWith',
  'in',
  'nin',
  'exists',
  'regex',
  'notRegex',
  'lenGt',
  'lenLt',
];

/** 需要数字值的比较符（后端要求 number） */
const NUMERIC_CMP = new Set(['gt', 'gte', 'lt', 'lte', 'lenGt', 'lenLt']);

export function newLeaf(partial: Partial<CondLeafState> = {}): CondLeafState {
  return { id: nextId(), root: 'status', sub: '', cmp: 'eq', value: '', ...partial };
}

export function newGroup(logic: CondLogic = 'and'): CondGroupState {
  return { id: nextId(), logic, leaves: [], groups: [] };
}

/** 根字段是否需要子键 */
export function isDottedRoot(root: string): boolean {
  return DOTTED_ROOTS.includes(root);
}

/** 拼出提交给后端的完整字段名 */
export function leafField(leaf: CondLeafState): string {
  const root = (leaf.root ?? '').trim();
  if (!root) return '';
  if (!isDottedRoot(root)) return PLAIN_ROOTS.includes(root) ? root : '';
  const sub = (leaf.sub ?? '').trim();
  return sub ? `${root}.${sub}` : '';
}

/** 该行是否填写完整（不完整的行在生成 JSON 时被忽略） */
export function leafIsComplete(leaf: CondLeafState): boolean {
  if (!leafField(leaf)) return false;
  if (leaf.cmp === 'exists') return true;
  const text = (leaf.value ?? '').trim();
  if (text === '') return false;
  if (leaf.cmp === 'in' || leaf.cmp === 'nin') {
    return text.split(',').some((item) => item.trim() !== '');
  }
  return true;
}

/** 文本值 → 后端期望的类型 */
function typedValue(leaf: CondLeafState): unknown {
  const raw = (leaf.value ?? '').trim();
  if (leaf.cmp === 'in' || leaf.cmp === 'nin') {
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  }
  if (leaf.cmp === 'exists') return raw !== 'false';
  if (NUMERIC_CMP.has(leaf.cmp)) {
    const num = Number(raw);
    return raw !== '' && Number.isFinite(num) ? num : raw;
  }
  return leaf.value ?? '';
}

/** 一行 → pred 节点 */
export function leafPred(leaf: CondLeafState): Record<string, unknown> {
  return {
    op: 'pred',
    field: leafField(leaf),
    cmp: leaf.cmp,
    value: typedValue(leaf),
  };
}

/** 组 → 节点；空组返回 null（等价于「无该条件」） */
export function groupToNode(group: CondGroupState): Record<string, unknown> | null {
  const children: Array<Record<string, unknown>> = [];
  for (const leaf of group.leaves) {
    if (!leafIsComplete(leaf)) continue;
    children.push(leafPred(leaf));
  }
  for (const sub of group.groups) {
    const node = groupToNode(sub);
    if (node) children.push(node);
  }
  if (children.length === 0) return null;
  // 单条件不需要包一层 and/or，JSON 更短也更直观
  if (children.length === 1) return children[0];
  return { op: group.logic, children };
}

/** 组 → 条件 JSON 文本；无条件时返回 ''（后端视为恒真） */
export function conditionToJson(group: CondGroupState): string {
  const node = groupToNode(group);
  return node ? JSON.stringify(node) : '';
}

/** JSON 值 → 输入框文本 */
function valueToText(value: unknown, cmp: string): string {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? item : String(item))).join(', ');
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === undefined || value === null) return cmp === 'exists' ? 'true' : '';
  return String(value);
}

/** pred 节点 → 一行；不支持的形状返回 null（由调用方回退 JSON 模式） */
function fromPred(obj: Record<string, unknown>): CondLeafState | null {
  const field = typeof obj.field === 'string' ? obj.field.trim() : '';
  if (!field) return null;
  const dot = field.indexOf('.');
  const root = dot < 0 ? field : field.slice(0, dot);
  const sub = dot < 0 ? '' : field.slice(dot + 1);
  if (dot < 0 && !PLAIN_ROOTS.includes(root)) return null;
  if (dot >= 0 && !DOTTED_ROOTS.includes(root)) return null;
  if (dot >= 0 && sub === '') return null;

  const cmp = typeof obj.cmp === 'string' ? obj.cmp : '';
  if (!CMP_VALUES.includes(cmp)) return null;

  return newLeaf({ root, sub, cmp, value: valueToText(obj.value, cmp) });
}

/**
 * 节点 → 组。
 * 只接受 pred / and / or，且嵌套最多两层；其他形状（not、三层嵌套）返回 null。
 */
function fromNode(node: unknown, depth: number): CondGroupState | null {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  const obj = node as Record<string, unknown>;
  const op = obj.op;

  if (op === 'pred') {
    const leaf = fromPred(obj);
    if (!leaf) return null;
    const group = newGroup();
    group.leaves.push(leaf);
    return group;
  }
  if (op !== 'and' && op !== 'or') return null;
  if (depth > 1) return null;

  const children = obj.children;
  if (!Array.isArray(children) || children.length === 0) return null;

  const group = newGroup(op);
  for (const child of children) {
    if (!child || typeof child !== 'object' || Array.isArray(child)) return null;
    const childOp = (child as Record<string, unknown>).op;
    if (childOp === 'pred') {
      const leaf = fromPred(child as Record<string, unknown>);
      if (!leaf) return null;
      group.leaves.push(leaf);
      continue;
    }
    // 只有根层能挂嵌套组；嵌套组内部只允许 pred
    if (depth !== 0) return null;
    const sub = fromNode(child, depth + 1);
    if (!sub) return null;
    group.groups.push(sub);
  }
  return group;
}

/** 条件 JSON 文本 → 组；空文本返回空组，无法可视化返回 null */
export function parseConditionText(raw: string): CondGroupState | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return newGroup();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  return fromNode(parsed, 0);
}

/** 快捷模板 */
export type QuickTemplate = 'error' | 'post' | 'bot';

export function quickTemplate(kind: QuickTemplate): CondGroupState {
  const group = newGroup('and');
  if (kind === 'error') {
    group.leaves.push(newLeaf({ root: 'status', cmp: 'gte', value: '400' }));
  } else if (kind === 'post') {
    group.leaves.push(newLeaf({ root: 'method', cmp: 'eq', value: 'POST' }));
  } else {
    group.leaves.push(newLeaf({ root: 'reqHeader', sub: 'user-agent', cmp: 'contains', value: 'bot' }));
  }
  return group;
}
