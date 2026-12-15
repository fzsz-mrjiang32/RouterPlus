/**
 * v0.11.7：被拦截流量（999 / 403）的「拦截原因」推导。
 *
 * 背景：drop 处置的请求在 HTTP 层没有响应，落库约定用 999 表示；流量页此前只显示一个
 * 999 徽标，用户看不出「为什么被拦」——是 IP 封禁、WAF 名单、还是某条 drop 规则。
 *
 * 这里把落库时写在 note / wafHit / errorType 上的线索归一成结构化原因：
 *   - note = 'ip_banned'            → IP 封禁（原因/处置方式/到期时间由调用方补）
 *   - note = 'waf_access' + wafHit  → WAF 访问控制名单命中（action=block 才算拦截）
 *   - note = 'device_banned'        → 设备封禁
 *   - note = 'drop:<ruleId>' 或 errorType='dropped' → 规则 drop 动作
 *
 * 纯函数、无 IO：查库（封禁原因 / 规则名）由 resolver 补进来，方便单测直接覆盖口径。
 */

export type BlockSource = 'ip_banned' | 'waf_access' | 'device_banned' | 'rule_drop' | 'unknown';

export interface WafHitInfo {
  /** 命中的名单：whitelist / blacklist / geo 等 */
  list: string | null;
  /** 命中类型：admin / country / ip / cidr … */
  kind: string | null;
  /** allow=放行 / block=拦截 */
  action: string | null;
  /** 命中规则 id（WAF 名单规则） */
  ruleId: string | null;
  /** 处置方式：drop / status403 */
  method: string | null;
}

export interface BlockReason {
  source: BlockSource;
  /** 处置方式：drop=丢弃连接（落 999）/ status403=返回 403 */
  method: 'drop' | 'status403' | null;
  /** 人类可读原因（封禁原因 / 规则名 / WAF 说明）；没有则为 null */
  reason: string | null;
  /** 命中的规则 id（规则 drop / WAF 名单规则） */
  ruleId: string | null;
  /** 命中的规则名（调用方按 id 解析后回填） */
  ruleName: string | null;
  /** WAF 命中详情（仅 waf_access） */
  waf: WafHitInfo | null;
  /** 封禁到期时间（ISO；永久封禁为 null） */
  expiresAt: string | null;
  /** 封禁是否仍生效（null=不适用） */
  active: boolean | null;
  /** 原始落库 note（排障用） */
  note: string | null;
}

export interface BlockReasonInput {
  status: number;
  note?: string | null;
  wafHit?: string | null;
  errorType?: string | null;
  errorMessage?: string | null;
  matchedRuleId?: string | null;
}

/** 解析落库的 wafHit JSON 文本；非法 / 缺字段返回 null，绝不 throw */
export function parseWafHit(raw: string | null | undefined): WafHitInfo | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
    return {
      list: text(rec.list),
      kind: text(rec.kind),
      action: text(rec.action),
      ruleId: text(rec.ruleId),
      method: text(rec.method),
    };
  } catch {
    return null;
  }
}

/** 是否属于「被拦截」的行（决定要不要展示拦截原因） */
export function isBlockedRow(input: BlockReasonInput): boolean {
  const note = String(input.note ?? '').trim();
  if (note === 'ip_banned' || note === 'waf_access' || note === 'device_banned') return true;
  if (note.startsWith('drop:')) return true;
  if (String(input.errorType ?? '').trim() === 'dropped') return true;
  return input.status === 999;
}

/**
 * 推导拦截原因（不含查库部分）。非拦截行返回 null。
 * 调用方拿到结果后可以继续补 reason / ruleName / expiresAt / active。
 */
export function buildBlockReason(input: BlockReasonInput): BlockReason | null {
  if (!isBlockedRow(input)) return null;
  const note = String(input.note ?? '').trim() || null;
  const waf = parseWafHit(input.wafHit);
  const base: BlockReason = {
    source: 'unknown',
    method: null,
    reason: null,
    ruleId: null,
    ruleName: null,
    waf: null,
    expiresAt: null,
    active: null,
    note,
  };

  if (note === 'ip_banned') {
    return { ...base, source: 'ip_banned' };
  }
  if (note === 'device_banned') {
    return { ...base, source: 'device_banned' };
  }
  if (note === 'waf_access') {
    // 白名单放行（action=allow）不算拦截，只是「命中过名单」
    if (waf && waf.action === 'allow') return null;
    const method = waf?.method === 'status403' ? 'status403' : 'drop';
    return {
      ...base,
      source: 'waf_access',
      method,
      waf,
      ruleId: waf?.ruleId ?? null,
      reason: waf ? `${waf.list ?? '名单'}${waf.kind ? `（${waf.kind}）` : ''}` : null,
    };
  }
  if (note?.startsWith('drop:')) {
    return {
      ...base,
      source: 'rule_drop',
      method: 'drop',
      ruleId: note.slice('drop:'.length) || (input.matchedRuleId ?? null),
    };
  }
  if (String(input.errorType ?? '').trim() === 'dropped') {
    return { ...base, source: 'rule_drop', method: 'drop', ruleId: input.matchedRuleId ?? null };
  }
  // status=999 但没有任何线索：如实标为未知，不编造原因
  return {
    ...base,
    source: 'unknown',
    method: 'drop',
    reason: input.errorMessage ? String(input.errorMessage) : null,
    ruleId: input.matchedRuleId ?? null,
  };
}
