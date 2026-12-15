import { Injectable, Logger } from '@nestjs/common';
import type { Rule } from '@prisma/client';
import { RulesService } from '../rules/rules.service';
import { evalCondition, parseCondition, type CondSubject } from '../common/rewrite/conditions';
import { parseMethods } from '../common/rule-scope';

/** WebSocket 升级请求的动作决策 */
export type WsAction =
  | { kind: 'pass' }
  | { kind: 'deny' }
  | { kind: 'drop' }
  | { kind: 'redirect'; to: string; status: 301 | 302 | 307 | 308 }
  | { kind: 'mock'; status: number; headers: Record<string, string>; body: string }
  | { kind: 'tunnel'; upstream: string };

export interface WsRuleDecisionInput {
  rules: Rule[];
}

/** 动作优先级：drop > redirect > deny/block > mock > rewrite/passthrough */
const ACTION_PRIORITY: Record<string, number> = {
  drop: 50,
  redirect: 40,
  deny: 30,
  block: 30,
  mock: 20,
  rewrite: 10,
  passthrough: 10,
};

/**
 * 从已匹配的规则里选出 WS 动作（纯函数）。
 * 已是「条件通过」的候选集；这里只按动作优先级挑一条。
 * 升级请求在规则里 method 需匹配 GET（或 *），否则调用方不该把规则传进来。
 */
export function pickWsAction(rules: Rule[]): WsAction {
  const usable = rules.filter((r) => {
    const a = String(r.action ?? '').toLowerCase();
    return a in ACTION_PRIORITY;
  });
  if (usable.length === 0) return { kind: 'pass' };
  usable.sort((a, b) => (ACTION_PRIORITY[b.action] ?? 0) - (ACTION_PRIORITY[a.action] ?? 0) || b.priority - a.priority);
  const rule = usable[0];
  const action = String(rule.action).toLowerCase();
  if (action === 'drop') return { kind: 'drop' };
  if (action === 'deny' || action === 'block') return { kind: 'deny' };
  if (action === 'redirect') {
    const raw = typeof (rule as { redirectTo?: string | null }).redirectTo === 'string'
      ? (rule as { redirectTo?: string | null }).redirectTo!.trim()
      : '';
    const st = Number((rule as { redirectStatus?: number | null }).redirectStatus);
    const status = st === 301 || st === 302 || st === 307 || st === 308 ? st : 302;
    return { kind: 'redirect', to: raw, status };
  }
  if (action === 'mock') {
    const st = Number((rule as { mockStatus?: number | null }).mockStatus);
    return {
      kind: 'mock',
      status: Number.isInteger(st) && st >= 100 && st <= 599 ? st : 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: typeof (rule as { mockBody?: string | null }).mockBody === 'string'
        ? (rule as { mockBody?: string | null }).mockBody!
        : '{}',
    };
  }
  if (action === 'rewrite' || action === 'passthrough') {
    const target = (rule as { passthroughUrl?: string | null }).passthroughUrl;
    if (typeof target === 'string' && target.trim()) return { kind: 'tunnel', upstream: target.trim() };
    return { kind: 'pass' };
  }
  return { kind: 'pass' };
}

/** 判断规则 method 字段是否允许 GET（升级请求按 GET 处理） */
export function wsMethodMatches(rule: MatchableMethod): boolean {
  const methods = parseMethods(rule.matchMethod);
  return methods.length === 0 || methods.includes('*') || methods.includes('GET');
}

interface MatchableMethod {
  matchMethod?: string | null;
}

@Injectable()
export class WsRuleService {
  private readonly logger = new Logger(WsRuleService.name);

  constructor(private readonly rules: RulesService) {}

  /**
   * 判定一条升级请求的动作。复用 RulesService.matchAll（method=GET + path + site 作用域），
   * 再用条件 DSL 过滤（subject 注入 upgrade 头，条件可直接写 header.upgrade=websocket）。
   */
  async decide(
    path: string,
    siteId: string | null,
    reqHeaders: Record<string, string>,
    clientIp: string | null,
  ): Promise<WsAction> {
    let matched: Rule[];
    try {
      // matchAll 内部已按 priority 排序并做了 method/path 匹配；这里传 GET。
      matched = await this.rules.matchAll('GET', path, siteId, null);
    } catch (e) {
      this.logger.warn(`WS 规则匹配失败，按透传处理: ${String(e)}`);
      return { kind: 'pass' };
    }
    // 过滤：method 允许 GET + 条件求值通过
    const headers = { ...reqHeaders, upgrade: 'websocket' };
    const subject: CondSubject = {
      status: 0,
      method: 'GET',
      path,
      query: {},
      reqHeaders: headers,
      resHeaders: {},
      resBody: '',
      reqBody: '',
      user: null,
      clientIp,
      vars: {},
      // 二期：升级请求的协议标记，条件里可直接写 protocol=websocket
      protocol: 'websocket',
    };
    const passed = matched.filter((r) => {
      if (!wsMethodMatches(r)) return false;
      return evalCondition(parseCondition(r.condition), subject);
    });
    return pickWsAction(passed);
  }
}
