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
 * - `redirect` → `redirect`（301/302/307/308 + 目标），v2.0.0-a6 引擎已完整实现；
 * - `rewrite` / `passthrough` / `allow` 动作本身不改动作，仍是 `pass`；
 *   但规则携带的 `rewriteReqHeaders`（请求头改写，v2.0.0-a7）与 `rewriteSteps`
 *   （确定性改写步骤，v2.0.0-a8）会随载荷下发，由引擎在转发前应用。
 *   v2.0.0-a9 起 rewriteReqBody / rewriteResHeaders / rewriteSteps 的 jsonPath 步骤
 *   （响应体改写）均已由数据面真实执行；仍未迁移的只有 `op=script` 步（需 JS 沙箱），
 *   由 engine.service 的 `dataPlaneBlockers` 守卫，命中时整体回退稳定内核，不会静默失效；
 * - 动作优先级对齐 TS：`drop > redirect > deny > mock`（由 engine 侧 Picker 保证）。
 * - `matchPath` 为空表示**根路径**（历史 bug 曾把空值当通配，见 common/path.ts 注释），
 *   所以这里补 `/` 而不是 `*`。
 * - `matchMethod` 为空 → `*`；多方法（`GET,POST`）拆成多条，engine 侧同优先级。
 */

/** redirect 只接受这四个状态码，其余落 302（与 proxy.middleware.ts 一致） */
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

/**
 * 该改写模式是否执行 steps，对齐 `common/rewrite/phases.ts` 的 `capabilitiesOf`：
 * HEADERS 只跑头改写；AUTO/LEGACY/STEPS 都跑 steps（LEGACY 是存量默认值，
 * 收窄它会让老规则突然失效）。
 */
function stepsRunnable(mode: string | null | undefined): boolean {
  return String(mode ?? '').toUpperCase() !== 'HEADERS';
}

/**
 * 该改写模式是否执行头改写，对齐 `capabilitiesOf` 的 `headers` 位。
 * 目前 HEADERS / AUTO / LEGACY / STEPS 都执行头改写；留成函数是为了
 * 与 stepsRunnable / legacyFieldsRunnable 一起表达「模式 → 能力」的单一来源。
 */
function headersRunnable(mode: string | null | undefined): boolean {
  const m = String(mode ?? '').toUpperCase();
  // STEPS 模式只跑步骤，不跑 legacy 头配置；其余（含未知值）都跑
  return m !== 'STEPS';
}

/**
 * 该模式是否启用 legacy 字段（rewriteReqBody / rewriteResHeaders 的旧语义），
 * 对齐 TS `capabilitiesOf(mode).legacyFields`：只有 LEGACY（存量默认值）为真。
 */
function legacyFieldsRunnable(mode: string | null | undefined): boolean {
  const m = String(mode ?? '').toUpperCase();
  // 只有 HEADERS / STEPS 明确关掉 legacy 字段，其余（AUTO/LEGACY/未知）按默认开启
  return m !== 'HEADERS' && m !== 'STEPS';
}

/** engine RuleAction 的 JSON 表示：unit variant 是字符串，Mock/Redirect 是对象 */
export type EngineRuleAction =
  | 'pass'
  | 'deny'
  | 'drop'
  | { mock: { status: number; body: string } }
  | { redirect: { status: number; location: string } };

export interface EngineRulePayload {
  id: string;
  match_method: string;
  match_path: string;
  action: EngineRuleAction;
  enabled: boolean;
  /** 请求头改写配置（原始 JSON 文本），引擎侧按优先级顺序应用 */
  rewrite_req_headers?: string;
  /** 线性改写步骤（JSON 数组文本），引擎侧按 dir 分请求/响应阶段执行 */
  rewrite_steps?: string;
  /** v2.0.0-a8：响应头改写配置（原始 JSON 文本） */
  rewrite_res_headers?: string;
  /** v2.0.0-a8：请求体整体替换（原文，命中规则中最后一条生效） */
  rewrite_req_body?: string;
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
  redirectTo?: string | null;
  redirectStatus?: number | null;
  /** v2.0.0-a7：请求头改写（JSON 文本，形如 {"mode":"FULL","full":{...}}） */
  rewriteReqHeaders?: string | null;
  /** v2.0.0-a7：线性改写步骤（JSON 数组文本） */
  rewriteSteps?: string | null;
  /** v2.0.0-a8：响应头改写（JSON 文本，与请求头改写同结构） */
  rewriteResHeaders?: string | null;
  /** v2.0.0-a8：请求体整体替换（原文） */
  rewriteReqBody?: string | null;
  /** 改写模式：决定该规则是否跑 steps / 是否启用 legacy 字段 */
  rewriteMode?: string | null;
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
    case 'redirect':
      // v2.0.0-a6：目标为空视为非法（引擎侧会降级 502），仍下发让引擎按统一口径处理。
      action = {
        redirect: {
          status: REDIRECT_STATUSES.has(Number(r.redirectStatus)) ? Number(r.redirectStatus) : 302,
          location: String(r.redirectTo ?? ''),
        },
      };
      break;
    default:
      // rewrite / passthrough / allow 等依赖 rewrite 能力位，引擎未实现时透传。
      action = 'pass';
  }

  return methodList.map((method) => {
    const payload: EngineRulePayload = {
      id: methodList.length === 1 ? r.id : `${r.id}:${method}`,
      match_method: method,
      // 空路径 = 根路径（不是通配）
      match_path: r.matchPath || '/',
      action,
      enabled: r.enabled !== false,
    };
    // v2.0.0-a7：请求头改写（引擎侧确定性实现，与 TS 请求期口径对齐）。
    // 只下发「非空且不是空对象」的配置，避免引擎做无意义的解析。
    const rw = (r.rewriteReqHeaders ?? '').trim();
    if (rw && rw !== '{}' && rw !== 'null') payload.rewrite_req_headers = rw;
    // 改写步骤：与 TS `capabilitiesOf(rewriteMode).steps` 同口径——
    // HEADERS 模式不跑 steps，其余（AUTO/LEGACY/STEPS）都跑。
    const steps = (r.rewriteSteps ?? '').trim();
    if (steps && steps !== '[]' && steps !== 'null' && stepsRunnable(r.rewriteMode)) {
      payload.rewrite_steps = steps;
    }
    // v2.0.0-a8：响应头改写，与请求头改写同一套结构，空对象/空串不下发。
    const res = (r.rewriteResHeaders ?? '').trim();
    if (res && res !== '{}' && res !== 'null' && headersRunnable(r.rewriteMode)) {
      payload.rewrite_res_headers = res;
    }
    // v2.0.0-a8：请求体整体替换，只对启用 legacy 字段的模式生效（对齐 TS
    // `capabilitiesOf(rewriteMode).legacyFields`），空串视为不替换。
    const body = r.rewriteReqBody ?? '';
    if (body !== '' && legacyFieldsRunnable(r.rewriteMode)) {
      payload.rewrite_req_body = body;
    }
    return payload;
  });
}
