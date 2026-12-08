/**
 * 审计日志可读文本（T07.6 / F11.1）。
 *
 * 把 `action` + `detail`（JSON 文本）翻译成人类可读文案：
 * - 已登记的 action 走 i18n 模板（wafAccess.* / deviceLookup.query /
 *   device.bindUsers / traffic.rawView / traffic.rawDownloadToken /
 *   rule.reorder 等 T07 新增动作全部覆盖）；
 * - 批量动作（F11.1）渲染为「批量封禁了 N 个 IP（1.2.3.4、5.6.7.8 …）」：
 *   ≤5 个逐个列出，>5 个折叠为前 3 个 + 「等 N 个」；
 * - 历史遗留的拦截器动作名（banIps / bannedIps…）按同模板渲染，存量不回写数据；
 * - 未登记的 action 回退为「action + detail JSON」，但空壳 `{"args":{}}` 只显示动作名。
 */

/** i18n 翻译函数签名（与 vue-i18n t 兼容） */
type Translate = (key: string, params?: Record<string, string | number>) => string;

/** action → i18n key 映射 */
const ACTION_KEYS: Readonly<Record<string, string>> = {
  // ---- T07.6 WAF 访问控制 ----
  'wafAccess.create': 'auditText.wafCreate',
  'wafAccess.update': 'auditText.wafUpdate',
  'wafAccess.toggle': 'auditText.wafToggleOn',
  'wafAccess.delete': 'auditText.wafDelete',
  'wafAccess.import': 'auditText.wafImport',
  // ---- T07.6 deviceId 反查 / 绑定 ----
  'deviceLookup.query': 'auditText.deviceLookupQuery',
  'device.bindUsers': 'auditText.deviceBindUsers',
  // ---- T07.6 原文查看与下载 ----
  'traffic.rawView': 'auditText.rawView',
  'traffic.rawDownloadToken': 'auditText.rawDownloadToken',
  'traffic.exportResponses': 'auditText.exportResponses',
  'traffic.clear': 'auditText.trafficClear',
  // ---- 清空全部统计（quickfix） ----
  'stats.clearAll': 'auditText.statsClearAll',
  // ---- 规则 / 规则组 ----
  'rule.reorder': 'auditText.ruleReorder',
  'ruleGroup.reorder': 'auditText.ruleGroupReorder',
  'ruleGroup.setEnabled': 'auditText.ruleGroupSetEnabled',
  'ruleGroup.delete': 'auditText.ruleGroupDelete',
  'rule.hostHtml': 'auditText.ruleHostHtml',
  // ---- 会话 / IP 批量 ----
  'session.exportResponsesBatch': 'auditText.sessionExportBatch',
  'session.banDevicesBatch': 'auditText.sessionBanDevices',
  'session.kickBatch': 'auditText.sessionKickBatch',
  'ip.banBatch': 'auditText.ipBanBatch',
  'ip.unbanBatch': 'auditText.ipUnbanBatch',
  'ip.tagBatch': 'auditText.ipTagBatch',
  'ip.whitelistBatch': 'auditText.ipWhitelistBatch',
  // ---- F11.1：v0.9.0 拦截器遗留动作名（存量历史记录按新模板渲染，不回写数据） ----
  // bannedIps 实际是网关页的「查询封禁 IP 列表」字段名，被旧拦截器误记为审计
  bannedIps: 'auditText.bannedIpsQuery',
  banIps: 'auditText.ipBanBatch',
  unbanIps: 'auditText.ipUnbanBatch',
  tagIps: 'auditText.ipTagBatch',
  whitelistIps: 'auditText.ipWhitelistBatch',
  // ---- 配置 / 爬虫 / 托管文件 ----
  'config.updateOtaFullUrl': 'auditText.configOta',
  'config.export': 'auditText.configExport',
  'config.import': 'auditText.configImport',
  'crawler.addPathMark': 'auditText.crawlerAddMark',
  'crawler.removePathMark': 'auditText.crawlerRemoveMark',
  'crawler.markTraffic': 'auditText.crawlerMarkTraffic',
  'file.delete': 'auditText.fileDelete',
  // ---- F11.4 文件管理增强 ----
  'file.createFolder': 'auditText.fileCreateFolder',
  'file.rename': 'auditText.fileRename',
  // ---- v0.9.0 拦截器遗留动作名（存量单条记录，按 F11.1 / 等价模板渲染） ----
  kickSessions: 'auditText.sessionKickBatch',
  banSessionDevices: 'auditText.sessionBanDevices',
  deleteRuleGroup: 'auditText.ruleGroupDeleteName',
  toggleWafAccessRule: 'auditText.wafToggleOnName',
};

/** 折叠阈值：>5 个 IP 只列前 3 个 + 「等 N 个」 */
const LIST_FULL_MAX = 5;
/** 折叠时保留的前缀个数 */
const LIST_PREFIX_COUNT = 3;

/** 安全解析 detail JSON 文本；失败返回空对象 */
function parseDetail(detail: string | null | undefined): Record<string, unknown> {
  if (!detail) return {};
  try {
    const parsed: unknown = JSON.parse(detail);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 取数字型参数，缺失时给默认值 */
function num(params: Record<string, unknown>, key: string, fallback = 0): number {
  const value = params[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 从 detail 中提取字符串列表（IP 列表 / 会话 id 列表）。
 * 兼容两种结构：新结构 `{[key]:[...]}`（resolver 结构化审计）与
 * 拦截器历史结构 `{args:{[key]:[...]}}`（v0.9.0 存量记录）。
 */
function extractStringList(params: Record<string, unknown>, key: 'ips' | 'ids'): string[] {
  const nested = params.args;
  const fromNested =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)[key]
      : undefined;
  const list: unknown = Array.isArray(params[key]) ? params[key] : fromNested;
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

/** 提取 IP 列表（兼容 `{ips:[...]}` 与存量 `{args:{ips:[...]}}`） */
function extractIps(params: Record<string, unknown>): string[] {
  return extractStringList(params, 'ips');
}

/** 提取会话 id 列表（存量批量踢下线 / 封禁设备记录的 `{args:{ids:[...]}}`） */
function extractIds(params: Record<string, unknown>): string[] {
  return extractStringList(params, 'ids');
}

/**
 * 提取单对象动作的 name 字段（删除规则组等存量记录）。
 * 兼容顶层 `{name}` 与拦截器历史结构 `{args:{name}}`；取不到返回空串。
 */
function extractName(params: Record<string, unknown>): string {
  const nested = params.args;
  const nestedName =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>).name
      : undefined;
  const name = typeof params.name === 'string' ? params.name : nestedName;
  return typeof name === 'string' && name.trim() !== '' ? name : '';
}

/**
 * 提取 enabled 布尔字段（toggleWafAccessRule 存量记录）。
 * 兼容顶层与 `{args:{...}}` 嵌套；缺省按「启用」处理（与 wafAccess.toggle 语义一致）。
 */
function extractEnabled(params: Record<string, unknown>): boolean {
  const nested = params.args;
  const nestedEnabled =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>).enabled
      : undefined;
  const value = typeof params.enabled === 'boolean' ? params.enabled : nestedEnabled;
  return value !== false;
}

/** 字符串列表渲染：≤5 个全列，>5 个取前 3 个 + 「等 N 个」 */
function listText(items: string[], t: Translate): string {
  if (items.length > LIST_FULL_MAX) {
    return `${items.slice(0, LIST_PREFIX_COUNT).join('、')} ${t('auditText.moreItems', { n: items.length })}`;
  }
  return items.join('、');
}

/**
 * 未知 action 回退：action + detail JSON 原样。
 * 空壳 detail（`{}` / 拦截器遗留的 `{"args":{}}`）只显示动作名——
 * 「未知批量动作回退 JSON 但不得是空 args」（F11.1 验收）。
 */
function fallbackJson(action: string, detail: string | null | undefined): string {
  const text = (detail ?? '').trim();
  if (!text) return action;
  const parsed = parseDetail(text);
  const keys = Object.keys(parsed);
  if (keys.length === 0) return action;
  if (keys.length === 1 && keys[0] === 'args') {
    const args = parsed.args;
    if (args === null || args === undefined) return action;
    if (typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0) return action;
  }
  return `${action} ${text}`;
}

/** 批量 IP 动作渲染：有 IP 明细走「N 个 IP（列表）」模板，否则回退数量模板 */
function batchIpText(
  params: Record<string, unknown>,
  listKey: string,
  bareKey: string,
  t: Translate,
): string {
  const ips = extractIps(params);
  const count = num(params, 'count') || ips.length;
  if (ips.length > 0) {
    return t(listKey, { count, list: listText(ips, t) });
  }
  return t(bareKey, { count });
}

/**
 * 生成审计条目的可读操作文案。
 * @param action 审计动作标识（如 'wafAccess.create'）
 * @param detail 审计 detail JSON 文本（可能为 null / 非 JSON）
 * @param t      i18n 翻译函数
 */
export function auditActionText(action: string, detail: string | null | undefined, t: Translate): string {
  const params = parseDetail(detail);
  const key = ACTION_KEYS[action];

  if (!key) return fallbackJson(action, detail);

  switch (action) {
    case 'wafAccess.toggle':
      // detail.enabled 缺省时按「启用」处理，与后端 toggle 语义一致
      return t(params.enabled === false ? 'auditText.wafToggleOff' : 'auditText.wafToggleOn');
    case 'wafAccess.import':
      return t('auditText.wafImport', {
        imported: num(params, 'imported'),
        skipped: num(params, 'skippedCount'),
      });
    case 'deviceLookup.query':
      return params.ok === false
        ? t('auditText.deviceLookupFail')
        : t('auditText.deviceLookupOk', { count: num(params, 'count') });
    case 'device.bindUsers':
      return t('auditText.deviceBindUsers', { count: num(params, 'count') });
    case 'traffic.exportResponses':
      return t('auditText.exportResponses', { count: num(params, 'count') });
    case 'rule.reorder':
      return t('auditText.ruleReorder', { count: num(params, 'count') });
    // ---- F11.1 批量动作自然语言化 ----
    case 'ip.banBatch':
    case 'banIps':
      return batchIpText(params, 'auditText.ipBanBatchList', 'auditText.ipBanBatch', t);
    case 'ip.unbanBatch':
    case 'unbanIps':
      return batchIpText(params, 'auditText.ipUnbanBatchList', 'auditText.ipUnbanBatch', t);
    case 'ip.tagBatch':
    case 'tagIps':
      return batchIpText(params, 'auditText.ipTagBatchList', 'auditText.ipTagBatch', t);
    case 'ip.whitelistBatch':
    case 'whitelistIps':
      return params.enabled === false
        ? t('auditText.ipWhitelistRemoveBatch', { count: num(params, 'count') || extractIps(params).length })
        : batchIpText(params, 'auditText.ipWhitelistBatchList', 'auditText.ipWhitelistBatch', t);
    case 'session.banDevicesBatch':
      return t('auditText.sessionBanDevicesDetail', {
        devices: num(params, 'devices'),
        ips: num(params, 'ips'),
      });
    case 'session.kickBatch':
      return t('auditText.sessionKickBatchDetail', {
        ok: num(params, 'succeeded'),
        failed: num(params, 'failed'),
      });
    case 'session.exportResponsesBatch':
      return t('auditText.sessionExportBatchDetail', { n: num(params, 'sessions') });
    case 'file.rename':
      return t('auditText.fileRenameDetail', { to: String(params.to ?? '') });
    case 'file.createFolder':
      return t('auditText.fileCreateFolder', { name: String(params.name ?? '') });
    // ---- v0.9.0 存量拦截器遗留动作名（单条记录） ----
    case 'kickSessions': {
      const ids = extractIds(params);
      if (ids.length === 0) return t(key);
      return t('auditText.sessionKickBatchList', { count: ids.length, list: listText(ids, t) });
    }
    case 'banSessionDevices': {
      const ids = extractIds(params);
      if (ids.length === 0) return t(key);
      return t('auditText.sessionBanDevicesIdsList', { count: ids.length, list: listText(ids, t) });
    }
    case 'deleteRuleGroup': {
      const name = extractName(params);
      if (!name) return fallbackJson(action, detail);
      return t('auditText.ruleGroupDeleteName', { name });
    }
    case 'toggleWafAccessRule': {
      const name = extractName(params);
      if (!name) return fallbackJson(action, detail);
      return t(extractEnabled(params) ? 'auditText.wafToggleOnName' : 'auditText.wafToggleOffName', { name });
    }
    default:
      return t(key);
  }
}
