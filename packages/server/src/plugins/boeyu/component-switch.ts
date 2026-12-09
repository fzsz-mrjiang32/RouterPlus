/**
 * 微信 / QQ / 钉钉 二级功能开关（strategyComponents）—— 服务端唯一事实来源。
 *
 * 逆向依据：云管控 3.192.0（com.boeyu.honor.launcher）
 *
 *   com.boeyu.launcher.manage.control.ComSwitch
 *     - <clinit> 里 comMap 依次 put(1001..3004, "包名/Activity;包名/Activity...")
 *     - baseComMap 存三个应用的基础 Activity 白名单（BASE_COM_WX / BASE_COM_QQ / BASE_COM_DD）
 *     - getAppIdByAppName(String) 按**中文名**匹配：com.tencent.mm / com.tencent.mobileqq / com.alibaba.android.rimet
 *
 *   com.boeyu.launcher.net.WebService.makeDisabledComs(List<StrategyComponents>)
 *     ThirdComponent.mode = StringUtils.stringToInt(state, 0)   // 缺省 0
 *     ThirdComponent.comList = strToIntList(componentCode, ",")
 *     若 getAppIdByAppName(appName) 返回 null 或空 → 整条丢弃（开关静默失效）
 *
 *   com.boeyu.launcher.manage.control.SafeController$42.run()  ← 真正落地
 *     if (!isAppInstalled(pkg)) continue;
 *     switch (mode) {
 *       case 0: restoreAppCom(pkg);                       // 恢复该应用全部组件
 *       case 1: disableThirdCom(comp);                    // 禁用（整包级）
 *       case 2: restoreAppCom(pkg);                       // 先恢复
 *               if (hasValue(comList)) 再逐项 disableComponentIf(...)  // 再按 comList 禁用
 *     }
 *
 * 由此确定 state 是**三态**，不是二态：
 *
 *   "0" → mode 0 → 恢复（放开该应用全部二级功能）
 *   "1" → mode 1 → 禁用（整包级禁用，comList 被忽略）
 *   "2" → mode 2 → 先恢复，再按 componentCode 里的 id 逐项禁用（精确禁用）
 *
 * 历史错误（本次修正）：
 *   1. v0.9.7 的 normalizeComponentState() 把所有值压成 '0'/'1'，
 *      线上一条 mode=2 的策略被读入再生成就会变成 1，语义从"精确禁用某几项"
 *      变成"整包禁用"，属于静默放大管控范围的事故级错误；
 *   2. 码表 1009 标成"购物"、1011 标成"小程序"。实测 1009 = AppBrandUI00（小程序页面）、
 *      1011 = AppBrandLauncherUI（小程序入口）。ID_WX_SHOPPING 常量存在但**未进 comMap**，
 *      即购物没有对应码。
 */

/** 组件开关状态（客户端 ThirdComponent.mode 的三态） */
export type ComponentMode = 0 | 1 | 2;

/** 客户端认的三个应用名（getAppIdByAppName 按字符串匹配，改一个字就失效） */
export const COMPONENT_APP_NAMES = ['微信', 'QQ', '钉钉'] as const;
export type ComponentAppName = (typeof COMPONENT_APP_NAMES)[number];

/** 应用名 → 包名（ComSwitch.appIds） */
export const COMPONENT_APP_PACKAGES: Readonly<Record<ComponentAppName, string>> = {
  微信: 'com.tencent.mm',
  QQ: 'com.tencent.mobileqq',
  钉钉: 'com.alibaba.android.rimet',
};

/** 单个组件码元信息 */
export interface ComponentMeta {
  /** 组件码（1001..3004） */
  id: number;
  /** 所属应用（中文名，客户端按此匹配） */
  appName: ComponentAppName;
  /** 应用包名 */
  appId: string;
  /** 功能名 */
  label: string;
  /** 客户端 comMap 里对应的 Activity 数（用于校验码表是否漂移） */
  activityCount: number;
}

/**
 * 组件码表（23 项，与 ComSwitch.comMap 逐条对齐）。
 * label 是按 comMap 里 Activity 的实际功能命名的，**不是厂商文档的措辞**。
 */
export const COMPONENT_CATALOG: ComponentMeta[] = [
  { id: 1001, appName: '微信', appId: 'com.tencent.mm', label: '朋友圈', activityCount: 2 },
  { id: 1002, appName: '微信', appId: 'com.tencent.mm', label: '视频号', activityCount: 2 },
  { id: 1003, appName: '微信', appId: 'com.tencent.mm', label: '直播', activityCount: 1 },
  { id: 1004, appName: '微信', appId: 'com.tencent.mm', label: '扫一扫', activityCount: 1 },
  { id: 1005, appName: '微信', appId: 'com.tencent.mm', label: '摇一摇', activityCount: 1 },
  { id: 1006, appName: '微信', appId: 'com.tencent.mm', label: '看一看', activityCount: 1 },
  { id: 1007, appName: '微信', appId: 'com.tencent.mm', label: '搜一搜', activityCount: 1 },
  { id: 1008, appName: '微信', appId: 'com.tencent.mm', label: '附近', activityCount: 1 },
  { id: 1009, appName: '微信', appId: 'com.tencent.mm', label: '小程序（页面）', activityCount: 1 },
  { id: 1010, appName: '微信', appId: 'com.tencent.mm', label: '游戏', activityCount: 2 },
  { id: 1011, appName: '微信', appId: 'com.tencent.mm', label: '小程序（入口）', activityCount: 2 },
  { id: 2001, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '空间好友动态', activityCount: 4 },
  { id: 2002, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '近场快传', activityCount: 1 },
  { id: 2003, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '直播', activityCount: 2 },
  { id: 2004, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '扫一扫', activityCount: 2 },
  { id: 2005, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '公众号', activityCount: 3 },
  { id: 2006, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '内置浏览器', activityCount: 1 },
  { id: 2007, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '小世界', activityCount: 2 },
  { id: 2008, appName: 'QQ', appId: 'com.tencent.mobileqq', label: '小程序', activityCount: 1 },
  { id: 3001, appName: '钉钉', appId: 'com.alibaba.android.rimet', label: '好友/圈子', activityCount: 2 },
  { id: 3002, appName: '钉钉', appId: 'com.alibaba.android.rimet', label: '看一看', activityCount: 1 },
  { id: 3003, appName: '钉钉', appId: 'com.alibaba.android.rimet', label: '小程序', activityCount: 1 },
  { id: 3004, appName: '钉钉', appId: 'com.alibaba.android.rimet', label: '内置浏览器', activityCount: 1 },
];

/** 组件码总数（ComSwitch.comMap 实测 23 项） */
export const COMPONENT_COUNT = 23;

/** 组件码 → 元信息 */
export const COMPONENT_BY_ID = new Map<number, ComponentMeta>(COMPONENT_CATALOG.map((c) => [c.id, c]));

/** 按应用分组（编辑器按此渲染三个 Tab） */
export function componentsByApp(): Array<{ appName: ComponentAppName; appId: string; items: ComponentMeta[] }> {
  return COMPONENT_APP_NAMES.map((appName) => ({
    appName,
    appId: COMPONENT_APP_PACKAGES[appName],
    items: COMPONENT_CATALOG.filter((c) => c.appName === appName),
  }));
}

/** 该组件码是否属于指定应用 */
export function isComponentOfApp(id: number, appName: ComponentAppName): boolean {
  const meta = COMPONENT_BY_ID.get(id);
  return !!meta && meta.appName === appName;
}

/**
 * 把线上 state 解析为三态。
 *
 * 兼容历史写法（上游四种字符串 + 数字 + 布尔）：
 *   "0" / "false" / "off" / "no" / 0 / false      → 0（恢复）
 *   "1" / "true"  / "on"  / "yes" / 1 / true      → 1（整包禁用）
 *   "2" / 2                                       → 2（精确禁用）
 *   缺省 / 无法识别                                → 0（与客户端 stringToInt(state, 0) 一致）
 *
 * ⚠️ 关键：2 必须保留。旧实现把 2 归一成 1，会静默扩大管控范围。
 */
export function parseComponentMode(state: unknown): ComponentMode {
  if (state === null || state === undefined) return 0;
  if (typeof state === 'boolean') return state ? 1 : 0;
  if (typeof state === 'number') {
    if (state === 2) return 2;
    return state !== 0 ? 1 : 0;
  }
  const s = String(state).trim().toLowerCase();
  if (s === '2') return 2;
  if (['1', 'true', 'yes', 'on'].includes(s)) return 1;
  if (['0', 'false', 'no', 'off', ''].includes(s)) return 0;
  return 0;
}

/** 三态 → 线上字符串（客户端按字符串再转 int，这里输出规范形式） */
export function serializeComponentMode(mode: ComponentMode): string {
  return String(mode);
}

/** 三态的中文说明（表单选项文案） */
export const COMPONENT_MODE_LABELS: Readonly<Record<ComponentMode, string>> = {
  0: '恢复（放开全部二级功能）',
  1: '整包禁用（忽略组件码）',
  2: '精确禁用（仅禁用下列组件）',
};

/** 一条组件开关（归一后的内部表示） */
export interface NormalizedComponent {
  /** 客户端字段名是 PascalCase，这里保留原文 */
  StrategyComponentId: number;
  appName: ComponentAppName;
  appId: string;
  mode: ComponentMode;
  /** 精确禁用时生效的组件码 */
  componentCodes: number[];
  /** 原始 state 字符串（保留便于排查上游脏数据） */
  rawState: string;
}

/**
 * 解析一条 strategyComponents 记录。
 *
 * 兼容：
 *   - 键名 `StrategyComponentId` 与 `strategyComponentId`（首字母大小写两种历史写法）
 *   - state 的各种历史写法
 *   - componentCode 的逗号串（含空格、空项）
 *   - appName 非法 → 返回 null（客户端 getAppIdByAppName 返回 null 时会整条丢弃）
 */
export function parseComponentRecord(raw: unknown): NormalizedComponent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const idRaw = r.StrategyComponentId ?? r.strategyComponentId ?? r.strategycomponentid;
  const id = Number.parseInt(String(idRaw ?? ''), 10);
  if (!Number.isFinite(id)) return null;

  const appNameRaw = typeof r.appName === 'string' ? r.appName.trim() : '';
  if (!COMPONENT_APP_NAMES.includes(appNameRaw as ComponentAppName)) return null;
  const appName = appNameRaw as ComponentAppName;

  const mode = parseComponentMode(r.state);
  const codes: number[] = [];
  const codeRaw = r.componentCode;
  if (typeof codeRaw === 'string' && codeRaw.trim()) {
    for (const part of codeRaw.split(',')) {
      const n = Number.parseInt(part.trim(), 10);
      if (Number.isFinite(n)) codes.push(n);
    }
  } else if (Array.isArray(codeRaw)) {
    for (const part of codeRaw) {
      const n = Number.parseInt(String(part), 10);
      if (Number.isFinite(n)) codes.push(n);
    }
  }

  return {
    StrategyComponentId: id,
    appName,
    appId: COMPONENT_APP_PACKAGES[appName],
    mode,
    componentCodes: Array.from(new Set(codes)),
    rawState: r.state === null || r.state === undefined ? '' : String(r.state),
  };
}

/** 归一后的组件 → 写回线上的对象（键名必须是 PascalCase） */
export function serializeComponentRecord(c: NormalizedComponent): Record<string, unknown> {
  return {
    StrategyComponentId: c.StrategyComponentId,
    appName: c.appName,
    componentCode: c.componentCodes.join(','),
    state: serializeComponentMode(c.mode),
  };
}

/**
 * 校验一条组件记录，返回问题列表（空数组=通过）。
 * 这些是"写下去客户端不生效"的坑，必须在保存前拦住。
 */
export function validateComponentRecord(c: NormalizedComponent): string[] {
  const problems: string[] = [];
  if (!COMPONENT_BY_ID.has(c.StrategyComponentId)) {
    // StrategyComponentId 不是组件码本身，是"这条开关记录"的 id，允许任意非负整数
    if (c.StrategyComponentId < 0) problems.push(`StrategyComponentId 不能为负：${c.StrategyComponentId}`);
  }
  if (c.mode === 2) {
    if (c.componentCodes.length === 0) {
      problems.push(`state=2（精确禁用）但 componentCode 为空——客户端会退化成"恢复全部"，与意图相反`);
    }
    const foreign = c.componentCodes.filter((id) => !isComponentOfApp(id, c.appName));
    if (foreign.length > 0) {
      problems.push(
        `componentCode 含不属于「${c.appName}」的组件码：${foreign.join(',')}（该应用下这些码无效）`,
      );
    }
  }
  if (c.mode === 1 && c.componentCodes.length > 0) {
    problems.push(`state=1（整包禁用）时 componentCode 会被客户端忽略，建议清空以免误导`);
  }
  return problems;
}

/**
 * 一致性自检：码表项数、id 唯一、应用归属合法。
 */
export function auditComponentCatalog(): string[] {
  const problems: string[] = [];
  if (COMPONENT_CATALOG.length !== COMPONENT_COUNT) {
    problems.push(`组件码数量 ${COMPONENT_CATALOG.length} ≠ ${COMPONENT_COUNT}`);
  }
  const seen = new Set<number>();
  for (const c of COMPONENT_CATALOG) {
    if (seen.has(c.id)) problems.push(`组件码 ${c.id} 重复`);
    seen.add(c.id);
    if (!COMPONENT_APP_NAMES.includes(c.appName)) problems.push(`组件码 ${c.id} 应用名非法：${c.appName}`);
    if (COMPONENT_APP_PACKAGES[c.appName] !== c.appId) {
      problems.push(`组件码 ${c.id} 包名与应用不匹配：${c.appId} vs ${COMPONENT_APP_PACKAGES[c.appName]}`);
    }
  }
  return problems;
}
