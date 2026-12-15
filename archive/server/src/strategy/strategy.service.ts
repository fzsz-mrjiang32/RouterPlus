import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  CANONICAL_ALIASES,
  STRATEGY_COMPONENT_BY_ID,
  STRATEGY_COMPONENTS_CATALOG,
  STRATEGY_FIELD_GROUPS,
  STRATEGY_MISC_FIELDS,
  STRATEGY_TOP_LEVEL_KEYS,
  type FieldDef,
} from '../plugins/boeyu/boeyu.strategy-schema';
import {
  DEVICE_INTERFACE_ID_MIN,
  DEVICE_INTERFACE_ID_MAX,
  DEVICE_INTERFACE_COUNT,
  DEVICE_INTERFACE_GROUPS,
  DEVICE_INTERFACE_SWITCHES,
  isValidDeviceInterfaceId,
  parseDeviceInterfaceFlagList,
} from '../plugins/boeyu/boeyu.device-interface';
import {
  PREFERENCE_FIELD_COUNT,
  PREFERENCE_GROUPS,
  PREFERENCE_LIST_FIELDS,
  PREFERENCE_MAP_FIELDS,
  PREFERENCE_NESTED_OBJECTS,
  PREFERENCE_NULLABLE_BOOL_FIELDS,
  parsePreferenceCustom,
} from '../plugins/boeyu/boeyu.preference-schema';
import { COMPONENT_MODE_LABELS, componentsByApp } from '../plugins/boeyu/component-switch';

/** 校验/生成过程中发现的一条问题 */
export interface StrategyIssue {
  level: 'error' | 'warn';
  /** 字段路径，如 strategyComponents[0].StrategyComponentId；空串表示整份文档 */
  path: string;
  message: string;
}

export interface StrategyEnvelope {
  status: number;
  msg: string | null;
  data: Record<string, unknown>;
}

export interface ParsedStrategy {
  ok: boolean;
  /** 客户端拿到的完整信封（生成时原样回吐） */
  envelope: StrategyEnvelope;
  /** data 本体（规范化后） */
  policy: Record<string, unknown>;
  /** 原文是否带信封；粘贴裸 data 时为 false */
  hadEnvelope: boolean;
  issues: StrategyIssue[];
}

export interface GeneratedStrategy {
  policy: Record<string, unknown>;
  envelope: StrategyEnvelope;
  json: string;
  /** 相对原策略发生了变化的字段路径 */
  changed: string[];
  /** 自动补的变更戳说明（randomNum 等） */
  notes: string[];
  issues: StrategyIssue[];
}

/** 顶层字段（含杂项），用于规范化时确定键顺序 */
const TOP_FIELDS: FieldDef[] = [...STRATEGY_FIELD_GROUPS.flatMap((g) => g.fields), ...STRATEGY_MISC_FIELDS];

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function clone<T>(v: T): T {
  return structuredClone(v);
}

/** 值 → 整数（失败返回 fallback） */
function toInt(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Math.trunc(Number(v));
  if (typeof v === 'boolean') return v ? 1 : 0;
  return fallback;
}

/**
 * 数字字段的软转换：能救的救（"5" → 5、true → 1），救不回的**保留原值**。
 * 保留原值是为了让 validatePolicy 报出类型错误——直接把 "abc" 悄悄改成 0
 * 等于把用户填错的东西吞掉，保存后没人知道为什么值变了。
 */
function coerceNumber(v: unknown, fallback: number): unknown {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return fallback;
    if (Number.isFinite(Number(t))) return Math.trunc(Number(t));
  }
  return v;
}

/** 布尔字段的软转换：只认明确写法，其余保留原值交给校验 */
function coerceBool(v: unknown, fallback: boolean): unknown {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(s)) return false;
  }
  return v;
}

/** 值 → 字符串（对象/数组不硬转，交回原值让校验报错） */
function toStr(v: unknown, fallback: string): unknown {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v === null || v === undefined) return fallback;
  return v;
}

/** 值 → 字符串数组；逗号串会被拆开（上游两种写法都出现过） */
function toStrArray(v: unknown, fallback: string[]): string[] {
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : String(x ?? ''))).filter((x) => x !== '');
  if (typeof v === 'string') {
    return v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return fallback;
}

/**
 * 组件 state 归一：客户端是**三态**（SafeController$42.run 的 switch(mode)）。
 *
 *   0 → restoreAppCom(pkg)                       恢复该应用全部二级功能
 *   1 → disableThirdCom(comp)                    整包禁用（comList 被忽略）
 *   2 → restoreAppCom(pkg) + 按 comList 逐项禁用  精确禁用
 *
 * ⚠️ v0.9.7 及以前这里把所有值压成 '0'/'1'，线上一条 state=2 的策略读入再生成
 * 会变成 '1'，语义从"精确禁用某几项"放大成"整包禁用"——静默扩大管控范围。
 * 现在 '2' 原样保留；无法识别的值退回 '0'（与客户端 stringToInt(state, 0) 一致）。
 */
function normalizeComponentState(v: unknown): string {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '2') return '2';
    if (['1', 'true', 'yes', 'on'].includes(s)) return '1';
    if (['0', 'false', 'no', 'off', ''].includes(s)) return '0';
    return v;
  }
  if (typeof v === 'number') {
    if (v === 2) return '2';
    return v !== 0 ? '1' : '0';
  }
  if (typeof v === 'boolean') return v ? '1' : '0';
  return '0';
}

/** 按字段类型做一次"软转换"：能救的救回来，救不回的留原值给校验报错 */
function coerceField(def: FieldDef, value: unknown): unknown {
  const fb = def.fallback;
  switch (def.type) {
    case 'int':
    case 'long':
      return coerceNumber(value, typeof fb === 'number' ? fb : 0);
    case 'bool':
      return coerceBool(value, typeof fb === 'boolean' ? fb : false);
    case 'string':
      return toStr(value, typeof fb === 'string' ? fb : '');
    case 'string[]':
      return toStrArray(value, Array.isArray(fb) ? (fb as string[]) : []);
    case 'object':
      return isPlainObject(value) ? normalizeObject(def, value) : isPlainObject(fb) ? clone(fb) : null;
    case 'object[]': {
      const arr = Array.isArray(value) ? value : isPlainObject(value) ? [value] : [];
      return arr.filter(isPlainObject).map((item) => normalizeObject(def, item));
    }
    default:
      return value;
  }
}

/** 对象规范化：先按 schema 顺序填，再保留未知键（不丢上游新字段） */
function normalizeObject(def: FieldDef, obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const fields = def.fields ?? [];
  for (const f of fields) {
    const rawKey = [f.key, ...(f.aliases ?? [])].find((k) => k in obj);
    if (rawKey !== undefined) {
      out[f.key] = coerceField(f, obj[rawKey]);
    } else if (f.fallback !== undefined) {
      out[f.key] = clone(f.fallback);
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k in out) continue;
    if (fields.some((f) => f.key === k || (f.aliases ?? []).includes(k))) continue;
    out[k] = clone(v);
  }
  return out;
}

/**
 * 策略文档规范化。
 *
 * 只做"形状收敛"，不改业务值：
 * - 别名归一（strategyComponentId → StrategyComponentId）；
 * - 缺省补齐（networkMode 缺省会变 null，客户端拿 Integer 直接空指针）；
 * - softwareTime 单元素数组拍平成对象；
 * - strategyComponents 按组件 id 去重、state 归一为 "1"/"0"；
 * - desktopTheme.softwares 的 order 重排（重复 order 会让桌面图标乱序）。
 */
export function normalizePolicy(input: Record<string, unknown>): Record<string, unknown> {
  const src: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const canon = CANONICAL_ALIASES[k.toLowerCase()] ?? k;
    src[canon] = v;
  }

  // softwareTime：对象 / 单元素数组两种上游写法
  if (Array.isArray(src.softwareTime)) {
    src.softwareTime = src.softwareTime.length > 0 ? src.softwareTime[0] : {};
  }

  const out: Record<string, unknown> = {};
  for (const def of TOP_FIELDS) {
    if (def.key in src) {
      out[def.key] = coerceField(def, src[def.key]);
    } else if (def.fallback !== undefined) {
      out[def.key] = clone(def.fallback);
    }
  }
  // 未知顶层字段保留在末尾，避免"编辑器一保存就丢字段"
  for (const [k, v] of Object.entries(src)) {
    if (k in out) continue;
    if (TOP_FIELDS.some((d) => d.key === k)) continue;
    out[k] = clone(v);
  }

  // 组件开关：去重 + state 归一
  if (Array.isArray(out.strategyComponents)) {
    const seen = new Set<number>();
    out.strategyComponents = (out.strategyComponents as Record<string, unknown>[]).map((c) => ({
      ...c,
      state: normalizeComponentState(c.state),
    }));
    out.strategyComponents = (out.strategyComponents as Record<string, unknown>[]).filter((c) => {
      const id = toInt(c.StrategyComponentId, 0);
      if (id === 0) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  // 桌面图标排序：order 缺失或重复时按数组下标重排
  const theme = out.desktopTheme;
  if (isPlainObject(theme) && Array.isArray(theme.softwares)) {
    const orders = new Set<number>();
    let dirty = false;
    for (const sw of theme.softwares as Record<string, unknown>[]) {
      const o = toInt(sw.order, -1);
      if (o < 0 || orders.has(o)) {
        dirty = true;
        break;
      }
      orders.add(o);
    }
    if (dirty) {
      (theme.softwares as Record<string, unknown>[]).forEach((sw, i) => {
        sw.order = i;
      });
    }
  }

  return out;
}

/** 单个字段的类型校验；返回 null 表示没问题 */
function checkType(def: FieldDef, value: unknown): string | null {
  switch (def.type) {
    case 'int':
    case 'long':
      return typeof value === 'number' && Number.isFinite(value) ? null : `应为数字，实际是 ${typeof value}`;
    case 'bool':
      return typeof value === 'boolean' ? null : `应为布尔，实际是 ${typeof value}`;
    case 'string':
      return typeof value === 'string' ? null : `应为字符串，实际是 ${typeof value}`;
    case 'string[]':
      return Array.isArray(value) && value.every((x) => typeof x === 'string') ? null : '应为字符串数组';
    case 'object':
      return isPlainObject(value) ? null : '应为对象';
    case 'object[]':
      return Array.isArray(value) && value.every(isPlainObject) ? null : '应为对象数组';
    default:
      return null;
  }
}

/** 递归校验（不抛异常，全部收进 issues） */
function validateFields(fields: FieldDef[], obj: Record<string, unknown>, prefix: string, issues: StrategyIssue[]): void {
  for (const def of fields) {
    const path = prefix ? `${prefix}.${def.key}` : def.key;
    const value = obj[def.key];
    if (value === undefined || value === null) {
      if (def.fallback === undefined && def.type !== 'object' && def.type !== 'object[]') {
        issues.push({ level: 'warn', path, message: `${def.label} 缺失` });
      }
      continue;
    }
    const typeErr = checkType(def, value);
    if (typeErr) {
      issues.push({ level: 'error', path, message: `${def.label} ${typeErr}` });
      continue;
    }
    if (def.options && typeof value === 'string' && !def.options.includes(value)) {
      issues.push({ level: 'warn', path, message: `${def.label} 取值 "${value}" 不在已知范围（${def.options.join('/')}）` });
    }
    if (def.fields?.length && isPlainObject(value)) {
      validateFields(def.fields, value, path, issues);
    }
    if (def.fields?.length && Array.isArray(value)) {
      value.forEach((item, i) => {
        if (isPlainObject(item)) validateFields(def.fields ?? [], item, `${path}[${i}]`, issues);
      });
    }
  }
}

/**
 * 策略校验：类型 + 组件码表 + 业务必填。
 * 结论按"能不能下发"分两档：error 拦保存，warn 只提示。
 */
export function validatePolicy(policy: Record<string, unknown>): StrategyIssue[] {
  const issues: StrategyIssue[] = [];

  for (const key of Object.keys(policy)) {
    if (!STRATEGY_TOP_LEVEL_KEYS.includes(key)) {
      issues.push({ level: 'warn', path: key, message: `未知顶层字段 "${key}"，客户端会忽略` });
    }
  }

  validateFields(TOP_FIELDS, policy, '', issues);

  const strategy = isPlainObject(policy.strategy) ? policy.strategy : {};
  if (typeof strategy.strategyName === 'string' && strategy.strategyName.trim() === '') {
    issues.push({ level: 'warn', path: 'strategy.strategyName', message: '策略名称为空，控制台列表里不好认' });
  }
  if (toInt(strategy.strategyType, 0) === 0) {
    issues.push({ level: 'warn', path: 'strategy.strategyType', message: '策略类型为 0（未分类）' });
  }

  const randomNum = toInt(policy.randomNum, 0);
  if (randomNum === 0) {
    issues.push({
      level: 'warn',
      path: 'randomNum',
      message: '变更戳为 0，客户端可能认为策略没变而不重新应用',
    });
  }

  if (Array.isArray(policy.strategySoftware)) {
    policy.strategySoftware.forEach((app, i) => {
      const rec = isPlainObject(app) ? app : {};
      const pkg = typeof rec.packageName === 'string' ? rec.packageName.trim() : '';
      if (!pkg) {
        issues.push({ level: 'error', path: `strategySoftware[${i}].packageName`, message: '绑定应用缺包名' });
      }
    });
  }

  if (Array.isArray(policy.strategyComponents)) {
    const seen = new Map<number, number>();
    policy.strategyComponents.forEach((c, i) => {
      const rec = isPlainObject(c) ? c : {};
      const id = toInt(rec.StrategyComponentId, 0);
      const path = `strategyComponents[${i}].StrategyComponentId`;
      if (id === 0) {
        issues.push({ level: 'error', path, message: '组件 ID 缺失' });
        return;
      }
      if (!STRATEGY_COMPONENT_BY_ID.has(id)) {
        issues.push({ level: 'warn', path, message: `组件 ID ${id} 不在客户端码表（1001-3004）内，设备端会忽略` });
      }
      if (seen.has(id)) {
        issues.push({ level: 'warn', path, message: `组件 ID ${id} 重复（首次出现在第 ${seen.get(id)! + 1} 条），已自动去重` });
      } else {
        seen.set(id, i);
      }
      const meta = STRATEGY_COMPONENT_BY_ID.get(id);
      const appName = typeof rec.appName === 'string' ? rec.appName : '';
      if (meta && appName && appName !== meta.appName) {
        issues.push({
          level: 'warn',
          path: `strategyComponents[${i}].appName`,
          message: `组件 ${id} 属于「${meta.appName}」，这里写的是「${appName}」，客户端按 appName 匹配会失效`,
        });
      }
    });
  }

  // ---- 设备接口白名单（72 项，语义见 device-interface.ts）----
  const iface = isPlainObject(policy.strategyDeviceInterface) ? policy.strategyDeviceInterface : null;
  if (iface) {
    const rawFlag = iface.deviceInterfaceFlagList;
    const text =
      typeof rawFlag === 'string'
        ? rawFlag.trim()
        : rawFlag === undefined || rawFlag === null
          ? ''
          : String(rawFlag).trim();
    if (!text) {
      issues.push({
        level: 'warn',
        path: 'strategyDeviceInterface.deviceInterfaceFlagList',
        message: '白名单为空 → 客户端会把 72 项设备接口全部禁用（空串=全锁，不是"不限制"）',
      });
    } else {
      const parts = text.split(',').map((x) => x.trim()).filter(Boolean);
      for (const part of parts) {
        const n = Number.parseInt(part, 10);
        if (!Number.isFinite(n) || !isValidDeviceInterfaceId(n)) {
          issues.push({
            level: 'error',
            path: 'strategyDeviceInterface.deviceInterfaceFlagList',
            message: `"${part}" 不是合法接口 id（有效范围 ${DEVICE_INTERFACE_ID_MIN}-${DEVICE_INTERFACE_ID_MAX}），客户端会忽略该项`,
          });
        }
      }
      const parsed = parseDeviceInterfaceFlagList(text);
      if (parsed && parsed.size !== parts.length) {
        issues.push({
          level: 'warn',
          path: 'strategyDeviceInterface.deviceInterfaceFlagList',
          message: `存在重复 id，已按去重处理（${parts.length} → ${parsed.size}）`,
        });
      }
    }
  }

  // ---- preferenceCustom（208 字段总配置）----
  const rule = isPlainObject(policy.strategySoftwareRule) ? policy.strategySoftwareRule : null;
  if (rule && rule.preferenceCustom !== undefined && rule.preferenceCustom !== null) {
    const parsedPref = parsePreferenceCustom(rule.preferenceCustom);
    if (parsedPref.error) {
      issues.push({
        level: 'error',
        path: 'strategySoftwareRule.preferenceCustom',
        message: parsedPref.error,
      });
    } else if (parsedPref.value) {
      for (const k of parsedPref.unknownKeys) {
        issues.push({
          level: 'warn',
          path: `strategySoftwareRule.preferenceCustom.${k}`,
          message: `未知字段 "${k}"：不在客户端 PreferenceSettings 的 ${PREFERENCE_FIELD_COUNT} 个字段内，写下去不生效且不报错`,
        });
      }
      for (const m of parsedPref.typeMismatches) {
        issues.push({
          level: 'error',
          path: `strategySoftwareRule.preferenceCustom.${m.key}`,
          message: `类型不符：客户端要 ${m.expected}，实际是 ${m.actual}`,
        });
      }
    }
  }

  return issues;
}

/** 递归深合并：对象合并、数组整体替换（数组按"换一批"语义更符合直觉） */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return clone(base);
  if (!isPlainObject(base) || !isPlainObject(patch)) return clone(patch) as T;
  const out: Record<string, unknown> = { ...clone(base) };
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = clone(v);
    }
  }
  return out as T;
}

/** 逐字段差异（只比叶子，数组整体算一个节点） */
export function diffPolicy(before: unknown, after: unknown, prefix = ''): Array<{ path: string; before: unknown; after: unknown }> {
  const out: Array<{ path: string; before: unknown; after: unknown }> = [];
  const bothObj = isPlainObject(before) && isPlainObject(after);
  if (!bothObj) {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      out.push({ path: prefix || '(root)', before: before ?? null, after: after ?? null });
    }
    return out;
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (!(k in before)) {
      out.push({ path, before: null, after: after[k] ?? null });
      continue;
    }
    if (!(k in after)) {
      out.push({ path, before: before[k] ?? null, after: null });
      continue;
    }
    out.push(...diffPolicy(before[k], after[k], path));
  }
  return out;
}

/** 稳定序列化：schema 顺序在前，未知字段在后（JSON.stringify 保持插入序） */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

@Injectable()
export class StrategyService {
  private readonly logger = new Logger(StrategyService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 编辑器字段目录（前端不再硬编码字段，改 schema 即改界面） */
  catalog() {
    return {
      groups: STRATEGY_FIELD_GROUPS,
      misc: STRATEGY_MISC_FIELDS,
      components: STRATEGY_COMPONENTS_CATALOG,
      topLevelKeys: STRATEGY_TOP_LEVEL_KEYS,
      // v0.9.8：三块专用编辑器的目录也走服务端下发，前端不复制码表。
      // deviceInterfaceFlagList 是「允许白名单」，空串=全锁；这份目录带分组与中文名。
      deviceInterface: {
        count: DEVICE_INTERFACE_COUNT,
        idMin: DEVICE_INTERFACE_ID_MIN,
        idMax: DEVICE_INTERFACE_ID_MAX,
        groups: DEVICE_INTERFACE_GROUPS.map((g) => ({
          key: g.key,
          label: g.label,
          switches: DEVICE_INTERFACE_SWITCHES.filter((s) => s.group === g.key).map((s) => ({
            id: s.id,
            label: s.label,
          })),
        })),
      },
      // preferenceCustom 是 208 字段的 JSON 文本，这里给前端分组表单用。
      preference: {
        count: PREFERENCE_FIELD_COUNT,
        groups: PREFERENCE_GROUPS,
        nestedObjects: PREFERENCE_NESTED_OBJECTS,
        mapFields: PREFERENCE_MAP_FIELDS,
        listFields: PREFERENCE_LIST_FIELDS,
        nullableBoolFields: PREFERENCE_NULLABLE_BOOL_FIELDS,
      },
      // state 三态：0=恢复 / 1=整包禁用 / 2=精确禁用。
      componentModes: ([0, 1, 2] as const).map((mode) => ({ value: String(mode), label: COMPONENT_MODE_LABELS[mode] })),
      componentApps: componentsByApp(),
      // originalInterfaceList 解析成 originalSafeSwitches，推测为出厂白名单，只读展示。
      originalInterfaceHint: 'originalInterfaceList 是厂商出厂接口白名单（originalSafeSwitches），当前版本只读展示，不提供写入。',
    };
  }

  /**
   * 解析一段策略 JSON。
   *
   * 容忍四种输入：完整信封 / 裸 data / 字符串化的 data（双重编码）/ data 为单元素数组。
   * 解析失败不抛异常——编辑器要能把错误显示在界面上。
   */
  parse(raw: string): ParsedStrategy {
    const issues: StrategyIssue[] = [];
    const emptyEnvelope: StrategyEnvelope = { status: 200, msg: null, data: {} };
    const text = String(raw ?? '').trim();
    if (!text) {
      return { ok: false, envelope: emptyEnvelope, policy: {}, hadEnvelope: false, issues: [{ level: 'error', path: '', message: '内容为空' }] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return {
        ok: false,
        envelope: emptyEnvelope,
        policy: {},
        hadEnvelope: false,
        issues: [{ level: 'error', path: '', message: `JSON 解析失败: ${String(e instanceof Error ? e.message : e)}` }],
      };
    }
    if (typeof parsed === 'string') {
      // 双重编码
      try {
        parsed = JSON.parse(parsed);
        issues.push({ level: 'warn', path: '', message: '检测到双重编码的 JSON 字符串，已自动再解一层' });
      } catch {
        return { ok: false, envelope: emptyEnvelope, policy: {}, hadEnvelope: false, issues: [{ level: 'error', path: '', message: '内容是字符串但不是 JSON' }] };
      }
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, envelope: emptyEnvelope, policy: {}, hadEnvelope: false, issues: [{ level: 'error', path: '', message: '顶层必须是对象' }] };
    }

    const hadEnvelope = 'data' in parsed && ('status' in parsed || 'msg' in parsed);
    const envelope: StrategyEnvelope = hadEnvelope
      ? {
          status: toInt(parsed.status, 200),
          msg: typeof parsed.msg === 'string' ? parsed.msg : null,
          data: {},
        }
      : { status: 200, msg: null, data: {} };

    let data: unknown = hadEnvelope ? parsed.data : parsed;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        issues.push({ level: 'error', path: 'data', message: 'data 是字符串且不是 JSON' });
      }
    }
    if (Array.isArray(data)) {
      if (data.length === 1 && isPlainObject(data[0])) {
        issues.push({ level: 'warn', path: 'data', message: 'data 是单元素数组，已拍平成对象' });
        data = data[0];
      } else {
        issues.push({ level: 'error', path: 'data', message: 'data 是数组，策略应为对象' });
        data = {};
      }
    }
    const policy = normalizePolicy(isPlainObject(data) ? data : {});
    envelope.data = policy;

    const validation = validatePolicy(policy);
    issues.push(...validation);
    const ok = !issues.some((i) => i.level === 'error');
    return { ok, envelope, policy, hadEnvelope, issues };
  }

  /**
   * 以原策略为基底生成新策略。
   *
   * overrides 支持部分覆盖（深合并），数组整体替换；生成后统一规范化 + 校验。
   * 默认自动换 randomNum——不换的话客户端认为策略没变，设备不会重新应用（历史踩过的坑）。
   */
  generate(
    originalPolicy: Record<string, unknown>,
    overrides: Record<string, unknown> = {},
    opts: { bumpRandomNum?: boolean; status?: number; msg?: string | null } = {},
  ): GeneratedStrategy {
    const notes: string[] = [];
    const base = normalizePolicy(originalPolicy ?? {});
    const merged = normalizePolicy(deepMerge(base, overrides ?? {}));

    if (opts.bumpRandomNum !== false) {
      const prev = toInt(base.randomNum, 0);
      const next = toInt(merged.randomNum, 0);
      if (next === prev || next === 0) {
        merged.randomNum = Math.max(Date.now(), prev + 1);
        notes.push(`randomNum ${prev} → ${merged.randomNum}（变更戳必须换值，否则设备不重新应用）`);
      }
    }

    const issues = validatePolicy(merged);
    const envelope: StrategyEnvelope = {
      status: opts.status ?? 200,
      msg: opts.msg ?? null,
      data: merged,
    };
    return {
      policy: merged,
      envelope,
      json: stableStringify(envelope),
      changed: diffPolicy(base, merged).map((d) => d.path),
      notes,
      issues,
    };
  }

  /** 差异对比（编辑器"改了哪些"面板） */
  diff(beforeRaw: string, afterRaw: string) {
    const a = this.parse(beforeRaw);
    const b = this.parse(afterRaw);
    return {
      ok: a.ok && b.ok,
      changes: diffPolicy(a.policy, b.policy),
      issues: [...a.issues, ...b.issues],
    };
  }

  /** 从一条流量记录里取出策略响应原文（只认 getUserStrategy 系列） */
  async fromTraffic(trafficId: string): Promise<{ raw: string; path: string; ts: Date }> {
    const row = await this.prisma.trafficLog.findUnique({ where: { id: trafficId } });
    if (!row) throw new NotFoundException(`流量记录 ${trafficId} 不存在`);
    if (!/getUserStrategy/i.test(row.path)) {
      throw new NotFoundException(`流量 ${row.id} 不是策略接口（${row.path}）`);
    }
    if (!row.respBody) throw new NotFoundException(`流量 ${row.id} 没有响应体`);
    return { raw: row.respBody, path: row.path, ts: row.ts };
  }

  // ---------- 模板库 ----------

  async list(limit = 50, offset = 0) {
    const [items, total] = await Promise.all([
      this.prisma.strategyTemplate.findMany({ orderBy: { updatedAt: 'desc' }, take: limit, skip: offset }),
      this.prisma.strategyTemplate.count(),
    ]);
    return { items, total, hasMore: offset + items.length < total };
  }

  async get(id: string) {
    const row = await this.prisma.strategyTemplate.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`策略模板 ${id} 不存在`);
    return row;
  }

  async create(input: { name: string; raw: string; note?: string | null; source?: string }) {
    const parsed = this.parse(input.raw);
    const row = await this.prisma.strategyTemplate.create({
      data: {
        name: input.name.trim(),
        source: input.source ?? 'paste',
        originalJson: JSON.stringify(parsed.envelope, null, 2),
        draftJson: JSON.stringify(parsed.envelope, null, 2),
        note: input.note?.trim() ? input.note.trim() : null,
      },
    });
    this.logger.log(`策略模板创建 ${row.id} ${row.name}`);
    return row;
  }

  async update(id: string, input: { name?: string; draftJson?: string; note?: string | null }) {
    await this.get(id);
    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name.trim();
    if (input.note !== undefined) data.note = input.note?.trim() ? input.note.trim() : null;
    if (input.draftJson !== undefined) {
      // 存库前必须能解析，避免把坏 JSON 存成模板
      const parsed = this.parse(input.draftJson);
      data.draftJson = JSON.stringify(parsed.envelope, null, 2);
    }
    return this.prisma.strategyTemplate.update({ where: { id }, data });
  }

  async remove(id: string) {
    await this.get(id);
    await this.prisma.strategyTemplate.delete({ where: { id } });
    return true;
  }
}
