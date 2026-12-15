/**
 * 设备接口开关（deviceInterfaceFlagList）—— 72 项，服务端唯一事实来源。
 *
 * 逆向依据：云管控 3.192.0（com.boeyu.honor.launcher）
 *   com.boeyu.launcher.manage.control.SafeSwitch
 *     - static int[]  ids   = 1000..1071（<clinit> 中 const/16 v0, 72 + fill-array-data）
 *     - static String[] names = 72 个中文名，与 ids 下标一一对应
 *   com.boeyu.launcher.manage.control.SafeController
 *     - makeSafeSwitchMap()       : LinkedHashMap，把 ids 全部 put(id, true)
 *     - updateSafeSwitchList(map, flagList) :
 *           ids = strToIntSet(flagList, ",")      // 空串 / null → null
 *           for (e : map) e.setValue(true);       // ① 全部先置 true
 *           for (id : ids) map.put(id, false);    // ② 清单内的置 false
 *     - isSafeDisabled(id) : b = map.get(id); return b == null ? true : b;
 *
 * 由此确定语义（**与"位开关"或"启用清单"的直觉都不同，务必按此实现**）：
 *
 *   map 的 value 含义是「是否禁用」。true = 禁用，false = 可用。
 *   ⇒ deviceInterfaceFlagList 是**允许使用的白名单**（allow-list）。
 *      · 清单里出现的 id   → false → 该接口可用
 *      · 不在清单里的 id   → 保持 ① 的 true → 该接口被禁用
 *      · 字段缺失 / 空串   → strToIntSet 返回 null → 跳过 ② → 72 项全部 true → 全部禁用
 *
 *   即「默认全锁，显式放行」。这也解释了仓库种子数据里那条
 *   `flagList = 1001..1099` 的规则为何叫「全功能」——把所有 id 都列进白名单就是全开。
 *
 * 历史错误（本次修正）：
 *   v0.9.7 的 strategy-schema.ts 把该字段描述为「客户端按位解析」的普通字符串，
 *   既没给 72 个开关做表单，也没标明默认值方向，误改会直接把设备功能全放开或全锁死。
 */

/** 单个设备接口开关的元信息 */
export interface DeviceInterfaceSwitch {
  /** 开关 id（1000..1071） */
  id: number;
  /** 客户端内置中文名（SafeSwitch.names 原文，不要翻译、不要改写） */
  label: string;
  /** 所属分组 key */
  group: string;
}

/** 分组（编辑器按此渲染折叠面板） */
export interface DeviceInterfaceGroup {
  key: string;
  label: string;
  ids: number[];
}

/** 合法的开关 id 下界（含） */
export const DEVICE_INTERFACE_ID_MIN = 1000;
/** 合法的开关 id 上界（含） */
export const DEVICE_INTERFACE_ID_MAX = 1071;
/** 开关总数 */
export const DEVICE_INTERFACE_COUNT = 72;

/**
 * 分组表。顺序即界面展示顺序；每个 id 必须且只能出现一次（见 dev 断言与单测）。
 */
export const DEVICE_INTERFACE_GROUPS: DeviceInterfaceGroup[] = [
  { key: 'debug', label: '调试与开发者', ids: [1000, 1001, 1056] },
  { key: 'storage', label: '存储与传输', ids: [1002, 1009, 1030, 1035, 1065] },
  { key: 'location', label: '定位', ids: [1003, 1057] },
  { key: 'wireless', label: '无线与外设', ids: [1004, 1033, 1034, 1068] },
  { key: 'camera', label: '相机与截屏', ids: [1005, 1038, 1066] },
  { key: 'keynav', label: '按键与导航', ids: [1006, 1007, 1008, 1011, 1012, 1013, 1017, 1041] },
  { key: 'statusbar', label: '状态栏与通知', ids: [1010, 1028, 1062] },
  { key: 'telecom', label: '通话与消息', ids: [1014, 1015, 1016] },
  { key: 'settings', label: '系统设置', ids: [1018, 1024, 1025, 1039, 1049] },
  { key: 'appinstall', label: '应用安装与卸载', ids: [1019, 1029, 1051, 1055] },
  { key: 'network', label: '网络', ids: [1021, 1022, 1023, 1058, 1059] },
  { key: 'lockscreen', label: '锁屏与安全', ids: [1026, 1032, 1042, 1048, 1063, 1070] },
  { key: 'sim', label: 'SIM 与账户', ids: [1027, 1060] },
  { key: 'tether', label: '网络共享', ids: [1031] },
  { key: 'power', label: '电源与省电', ids: [1036] },
  { key: 'browser', label: '浏览器', ids: [1037] },
  { key: 'window', label: '多窗口与桌面', ids: [1040, 1044, 1053, 1054] },
  { key: 'appearance', label: '外观与壁纸', ids: [1043, 1046, 1047, 1071] },
  { key: 'appcontrol', label: '应用控制', ids: [1045, 1061, 1067] },
  { key: 'mode', label: '模式与恢复', ids: [1020, 1050, 1064, 1052] },
  { key: 'remote', label: '远程与镜像', ids: [1069] },
];

/** id → 中文名（来自 SafeSwitch.names，下标对齐 ids = 1000..1071） */
export const DEVICE_INTERFACE_LABELS: Readonly<Record<number, string>> = {
  1000: '调试',
  1001: 'adb',
  1002: 'mtp',
  1003: '定位',
  1004: '蓝牙',
  1005: '相机',
  1006: 'home键',
  1007: 'back键',
  1008: 'recent键',
  1009: '外置sd卡',
  1010: '状态栏',
  1011: '电源键短按',
  1012: '电源键长按',
  1013: '音量键',
  1014: '通话',
  1015: '短信',
  1016: '录音',
  1017: '导航栏',
  1018: '显示设置菜单',
  1019: '安装未知应用',
  1020: '恢复出厂设置',
  1021: '飞行模式',
  1022: '移动网络',
  1023: 'wifi高级设置',
  1024: '系统设置',
  1025: '系统升级',
  1026: '锁屏密码',
  1027: 'sim卡',
  1028: '通知栏',
  1029: '任意安装应用',
  1030: '文件分享',
  1031: '网络共享',
  1032: '滑动锁屏',
  1033: 'NFC',
  1034: '红外',
  1035: 'OTG',
  1036: '省电模式',
  1037: '系统浏览器',
  1038: '手动截屏',
  1039: '应用详情',
  1040: '多窗口',
  1041: '悬浮导航',
  1042: '安全模式',
  1043: '设置壁纸',
  1044: '原生桌面',
  1045: '应用控制',
  1046: '简洁用户界面',
  1047: '隐藏应用市场标签',
  1048: '设备所有者',
  1049: '隐私设置',
  1050: '电脑模式',
  1051: '卸载模式(作废)',
  1052: '后台运行',
  1053: '悬浮图标',
  1054: '动态应用图标',
  1055: '卸载预装应用',
  1056: '启用错误警告',
  1057: '启用实时定位',
  1058: 'APN',
  1059: 'VPN',
  1060: '账号登录',
  1061: '任意启动应用',
  1062: '全局状态栏',
  1063: '全局锁屏密码',
  1064: '切换模式',
  1065: 'SD卡升级',
  1066: '摄像头',
  1067: '应用分身',
  1068: '星闪',
  1069: '远程桌面',
  1070: '隐私空间',
  1071: '应用市场',
};

/** 全部开关的扁平列表（顺序同 ids） */
export const DEVICE_INTERFACE_SWITCHES: DeviceInterfaceSwitch[] = Array.from(
  { length: DEVICE_INTERFACE_COUNT },
  (_, i) => {
    const id = DEVICE_INTERFACE_ID_MIN + i;
    const group = DEVICE_INTERFACE_GROUPS.find((g) => g.ids.includes(id));
    return { id, label: DEVICE_INTERFACE_LABELS[id], group: group ? group.key : 'misc' };
  },
);

/** id → 元信息 */
export const DEVICE_INTERFACE_BY_ID = new Map<number, DeviceInterfaceSwitch>(
  DEVICE_INTERFACE_SWITCHES.map((s) => [s.id, s]),
);

/** 该 id 是否是合法开关（对应客户端 SafeSwitch.isValidSwitch） */
export function isValidDeviceInterfaceId(id: number): boolean {
  return Number.isInteger(id) && id >= DEVICE_INTERFACE_ID_MIN && id <= DEVICE_INTERFACE_ID_MAX;
}

/**
 * 解析 deviceInterfaceFlagList（逗号分隔的"允许"清单）为 Set。
 *
 * 与客户端 strToIntSet 对齐：
 *   - null / undefined / 空串 / 只有空白 → 返回 null（调用方应理解为"全部禁用"）
 *   - 非法项（非数字、负数、超出 1000..1071）丢弃
 *   - 去重
 */
export function parseDeviceInterfaceFlagList(raw: unknown): Set<number> | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'string' ? raw.trim() : String(raw).trim();
  if (!text) return null;
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const n = Number.parseInt(part.trim(), 10);
    if (Number.isFinite(n) && isValidDeviceInterfaceId(n)) out.add(n);
  }
  return out.size > 0 ? out : null;
}

/**
 * 序列化为 deviceInterfaceFlagList 字符串。
 * 始终按 id 升序输出，保证同一份策略生成的字符串稳定（便于 diff 与缓存比对）。
 */
export function serializeDeviceInterfaceFlagList(ids: Iterable<number>): string {
  const valid = Array.from(new Set(ids)).filter(isValidDeviceInterfaceId).sort((a, b) => a - b);
  return valid.join(',');
}

/** 某个接口是否被允许（true = 可用）。flagList 为空时返回 false（全禁用）。 */
export function isDeviceInterfaceAllowed(raw: unknown, id: number): boolean {
  const set = parseDeviceInterfaceFlagList(raw);
  if (!set) return false;
  return set.has(id);
}

/**
 * 把 flagList 展开成 72 项 { id, label, allowed } 的勾选态，供表单直接渲染。
 * 这是编辑器里"开关面板"的唯一数据源。
 */
export function expandDeviceInterfaceFlags(raw: unknown): Array<DeviceInterfaceSwitch & { allowed: boolean }> {
  const set = parseDeviceInterfaceFlagList(raw);
  return DEVICE_INTERFACE_SWITCHES.map((s) => ({ ...s, allowed: set ? set.has(s.id) : false }));
}

/**
 * 从勾选态收拢回 flagList 字符串（表单提交时调用）。
 * 全不勾 → 空串（与客户端"全禁用"等价，不要写成 "0" 之类的假值）。
 */
export function collapseDeviceInterfaceFlags(allowedIds: Iterable<number>): string {
  return serializeDeviceInterfaceFlagList(allowedIds);
}

/**
 * 一致性自检：分组必须恰好覆盖 1000..1071 且无重复、无越界。
 * 返回问题列表，空数组表示通过。单测与启动期断言都用它。
 */
export function auditDeviceInterfaceCatalog(): string[] {
  const problems: string[] = [];
  const seen = new Map<number, number>();
  for (const g of DEVICE_INTERFACE_GROUPS) {
    for (const id of g.ids) {
      if (!isValidDeviceInterfaceId(id)) problems.push(`分组 ${g.key} 含越界 id ${id}`);
      seen.set(id, (seen.get(id) ?? 0) + 1);
    }
  }
  for (const [id, n] of seen) {
    if (n > 1) problems.push(`id ${id} 重复出现 ${n} 次`);
  }
  for (let id = DEVICE_INTERFACE_ID_MIN; id <= DEVICE_INTERFACE_ID_MAX; id += 1) {
    if (!seen.has(id)) problems.push(`id ${id}（${DEVICE_INTERFACE_LABELS[id] ?? '未命名'}）未分组`);
  }
  if (DEVICE_INTERFACE_SWITCHES.length !== DEVICE_INTERFACE_COUNT) {
    problems.push(`开关总数 ${DEVICE_INTERFACE_SWITCHES.length} ≠ ${DEVICE_INTERFACE_COUNT}`);
  }
  return problems;
}
