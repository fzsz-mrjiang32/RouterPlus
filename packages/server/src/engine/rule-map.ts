/**
 * DB 规则 → engine 规则载荷的纯映射。
 *
 * 单独成文件的原因：
 * 1. `engine.service.ts` 依赖 Nest / Prisma，脚本与基准测试无法直接 import；
 * 2. 语义对照测试（scripts/gen-rule-parity.mjs）必须和线上下发走**同一份**映射，
 *    否则测的是"另一套实现"，没有意义。
 *
 * 语义口径（与 TS 代理层一致，勿擅自"优化"）：
 * - `block` → `deny`（403），`drop` → `drop`（不响应），`mock` → `mock`；
 * - `redirect` / `rewrite` / `passthrough` / `allow` 在预览版引擎里暂不执行 → `pass`；
 * - `matchPath` 为空表示**根路径**（历史 bug 曾把空值当通配，见 common/path.ts 注释），
 *   所以这里补 `/` 而不是 `*`。
 * - `matchMethod` 为空 → `*`；多方法（`GET,POST`）拆成多条，engine 侧同优先级。
 */

/** engine RuleAction 的 JSON 表示：unit variant 是字符串，Mock 是对象 */
export type EngineRuleAction =
  | 'pass'
  | 'deny'
  | 'drop'
  | { mock: { status: number; body: string } };

export interface EngineRulePayload {
  id: string;
  match_method: string;
  match_path: string;
  action: EngineRuleAction;
  enabled: boolean;
}

/** 参与映射的规则字段（不依赖 Prisma 生成类型，便于脚本/测试复用） */
export interface EngineRuleSource {
  id: string;
  matchMethod?: string | null;
  matchPath?: string | null;
  action: string;
  enabled?: boolean;
  mockStatus?: number | null;
  mockBody?: string | null;
}

export function toEngineRules(r: EngineRuleSource): EngineRulePayload[] {
  const methods = String(r.matchMethod ?? '*')
    .split(',')
    .map((m) => m.trim().toUpperCase())
    .filter(Boolean);
  const methodList = methods.length ? methods : ['*'];

  // 与 engine RuleAction 的 serde 表示对齐：
  //   unit variant 序列化为 "pass"/"deny"/"drop" 字符串；
  //   Mock 是 struct variant，序列化为 {"mock":{status,body}}。
  let action: EngineRuleAction;
  switch (r.action) {
    case 'block':
      action = 'deny';
      break;
    case 'drop':
      action = 'drop';
      break;
    case 'mock':
      action = { mock: { status: r.mockStatus ?? 200, body: r.mockBody ?? '' } };
      break;
    default:
      action = 'pass';
  }

  return methodList.map((method) => ({
    id: methodList.length === 1 ? r.id : `${r.id}:${method}`,
    match_method: method,
    // 空路径 = 根路径（不是通配）
    match_path: r.matchPath || '/',
    action,
    enabled: r.enabled !== false,
  }));
}
