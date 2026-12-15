import type { Rule } from '@prisma/client';
import { fromJsonText } from './json-field';

/** 解析规则作用域（站点 id 数组）；空数组 / null 表示全局 */
export function parseScope(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const arr = fromJsonText<string[] | null>(raw, null);
  if (!Array.isArray(arr)) return [];
  return arr.filter((s): s is string => typeof s === 'string' && s.length > 0);
}

/** 序列化作用域：空数组统一写 '[]'（显式全局） */
export function serializeScope(ids: string[] | null | undefined): string {
  const clean = (ids ?? []).filter((s) => typeof s === 'string' && s.length > 0);
  return JSON.stringify([...new Set(clean)]);
}

/**
 * 规则是否作用于该站点。
 * - 全局规则（作用域为空）永远生效
 * - 站点作用域规则只在命中的站点下生效
 * - siteId 为 null（未匹配站点 / 走默认上游）时只有全局规则生效
 */
export function ruleInScope(rule: Pick<Rule, 'scopeSiteIds'>, siteId: string | null): boolean {
  const scope = parseScope(rule.scopeSiteIds);
  if (scope.length === 0) return true;
  if (!siteId) return false;
  return scope.includes(siteId);
}

/**
 * 解析 rule.matchMethod：逗号分隔、转大写、去重。
 * 'GET,POST' → ['GET','POST']；'*' → ['*']；null / '' → []（交给调用方按通配处理）。
 * 兼容旧单值 'GET' → ['GET']。
 */
export function parseMethods(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const text = raw.trim();
  if (text === '*') return ['*'];
  const out: string[] = [];
  for (const part of text.split(',')) {
    const method = part.trim().toUpperCase();
    if (method && !out.includes(method)) out.push(method);
  }
  return out;
}

/** 用户组作用域规则的结构化形状（避免依赖 Prisma 生成类型，便于纯函数测试） */
export interface UserGroupScopedRule {
  userGroupScope?: string | null;
  userGroupId?: string | null;
}

interface UserGroupScope {
  mode: 'include' | 'exclude' | 'none';
  ids: string[];
}

/** 把 userGroupScope 文本归一成 include/exclude + ids；解析不了就当无限制 */
function parseUserGroupScope(raw: string | null | undefined): UserGroupScope {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { mode: 'none', ids: [] };

  // 形式一：include:g1,g2 / exclude:g1
  const inline = /^(include|exclude)\s*:\s*(.*)$/i.exec(text);
  if (inline) {
    const ids = inline[2]
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { mode: inline[1].toLowerCase() as 'include' | 'exclude', ids };
  }

  // 形式二：JSON 对象 {"mode":"include","ids":["g1"]} 或 JSON 数组 ["g1"]
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      return { mode: 'include', ids: parsed.filter((s): s is string => typeof s === 'string' && s.length > 0) };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      const mode = typeof obj.mode === 'string' && /^(include|exclude)$/i.test(obj.mode.trim())
        ? (obj.mode.trim().toLowerCase() as 'include' | 'exclude')
        : 'include';
      const rawIds = Array.isArray(obj.ids) ? obj.ids : Array.isArray(obj.groupIds) ? obj.groupIds : [];
      const ids = rawIds.filter((s): s is string => typeof s === 'string' && s.length > 0);
      return { mode, ids };
    }
  } catch {
    /* 不是 JSON，走下面的纯文本形式 */
  }

  // 形式三：include / exclude（无 id 列表 = 不额外限制）
  if (/^(include|exclude)$/i.test(text)) return { mode: 'none', ids: [] };
  return { mode: 'none', ids: [] };
}

/**
 * 规则是否作用于该用户组。
 * - verifyEnabled=false（身份模块未开启用户组校验）直接 true
 * - 未配置 userGroupScope 直接 true
 * - include：必须在 id 列表内；exclude：不得在列表内
 */
export function ruleInUserGroupScope(
  rule: UserGroupScopedRule,
  userGroupId: string | null,
  verifyEnabled: boolean,
): boolean {
  if (!verifyEnabled) return true;
  const scope = parseUserGroupScope(rule.userGroupScope);
  if (scope.mode === 'none' || scope.ids.length === 0) return true;
  if (scope.mode === 'exclude') return !userGroupId || !scope.ids.includes(userGroupId);
  return !!userGroupId && scope.ids.includes(userGroupId);
}
