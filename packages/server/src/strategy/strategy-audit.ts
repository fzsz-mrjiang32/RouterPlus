/**
 * 历史策略只读排查：找出可能被旧 normalizeComponentState() 误改的记录。
 *
 * v0.9.7 及以前把 state='2'（恢复后按 componentCode 精确禁用）归一成 '1'
 * （整包禁用），会静默扩大管控范围。本模块只分析、不写库，供 CLI 与单测共用。
 */
import { COMPONENT_APP_NAMES, parseComponentMode } from './component-switch';
import { isValidDeviceInterfaceId } from './device-interface';

export interface AuditFinding {
  source: string;
  ref: string;
  level: 'suspicious' | 'info';
  appName: string;
  rawState: string;
  codes: string;
  reason: string;
}

/** 解析信封 / 裸 data / 双重编码，取 policy 对象；失败返回 null */
export function policyOf(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const data = obj.data ?? obj;
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
}

function codesOf(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  return String(raw ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 分析一份 policy，返回问题列表（只读，不修改入参） */
export function auditPolicy(policy: Record<string, unknown>, source: string, ref: string): AuditFinding[] {
  const out: AuditFinding[] = [];
  const components = Array.isArray(policy.strategyComponents) ? policy.strategyComponents : [];

  for (const item of components) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const rawState = r.state === null || r.state === undefined ? '' : String(r.state);
    const codes = codesOf(r.componentCode);
    const appName = String(r.appName ?? '');
    const id = String(r.StrategyComponentId ?? r.strategyComponentId ?? '?');
    const where = `${ref}#${id}`;

    // 最可疑：state='1'（整包禁用）却带组件码——旧版把 2 压成 1 后会留下这种痕迹
    if (parseComponentMode(rawState) === 1 && codes.length > 0) {
      out.push({
        source,
        ref: where,
        level: 'suspicious',
        appName,
        rawState,
        codes: codes.join(','),
        reason: 'state=1（整包禁用）但 componentCode 非空：旧版可能把 state=2 精确禁用压成了整包禁用，请人工核对',
      });
    }
    if (parseComponentMode(rawState) === 2) {
      out.push({
        source,
        ref: where,
        level: 'info',
        appName,
        rawState,
        codes: codes.join(','),
        reason: 'state=2 精确禁用：v0.9.7 读取再生成会丢成 1，需重新生成一次以固化三态',
      });
    }
    if (appName && !COMPONENT_APP_NAMES.includes(appName as (typeof COMPONENT_APP_NAMES)[number])) {
      out.push({
        source,
        ref: where,
        level: 'suspicious',
        appName,
        rawState,
        codes: codes.join(','),
        reason: `appName="${appName}" 客户端无法识别，该条开关会被整条丢弃`,
      });
    }
  }

  const iface = policy.strategyDeviceInterface as Record<string, unknown> | undefined;
  if (iface) {
    const raw = String(iface.deviceInterfaceFlagList ?? '');
    const bad = codesOf(raw).filter((x) => {
      const n = Number.parseInt(x, 10);
      return !Number.isFinite(n) || !isValidDeviceInterfaceId(n);
    });
    if (bad.length) {
      out.push({
        source,
        ref,
        level: 'suspicious',
        appName: '-',
        rawState: '-',
        codes: bad.join(','),
        reason: 'deviceInterfaceFlagList 含越界 id（有效 1000-1071），客户端会忽略',
      });
    }
    if (!raw.trim()) {
      out.push({
        source,
        ref,
        level: 'info',
        appName: '-',
        rawState: '-',
        codes: '',
        reason: 'deviceInterfaceFlagList 为空：客户端会把 72 项接口全部禁用',
      });
    }
  }

  return out;
}
