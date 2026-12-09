/**
 * getUserStrategy / getUserStrategyNoToken 策略模型（服务端唯一事实来源）。
 *
 * 来源：云管控 3.192.0 APK 逆向（classes.dex → com.boeyu.launcher.manage.control.ServerSafePolicy），
 * 字段名与客户端 Gson 反序列化字段逐字对齐——**大小写不能改**，改了下发过去客户端就是 null。
 *
 * 客户端消费路径：
 *   POST user/user/getUserStrategy            （带 token，安全策略）
 *   POST platformUser/getUserStrategyNoToken  （无 token，初始化策略）
 *   → 信封 { status, msg, data } → data 反序列化为 ServerSafePolicy → SafeController.updatePolicy()
 *
 * 三个已知的"上游不一致"，编辑器必须吸收（见 CANONICAL_ALIASES / normalizePolicy）：
 *   1. strategyComponents[].StrategyComponentId 首字母大写（不是 strategyComponentId）；
 *   2. state 是字符串，服务端历史上有 "1"/"0" 和 "true"/"false" 两种写法；
 *   3. softwareTime 既可能是对象，也可能是单元素数组。
 */

import { DEVICE_INTERFACE_COUNT } from './boeyu.device-interface';
import { PREFERENCE_FIELD_COUNT } from './boeyu.preference-schema';
import { COMPONENT_MODE_LABELS } from './component-switch';

/** 字段类型（只用于校验/表单渲染，不影响序列化） */
export type FieldType = 'string' | 'int' | 'long' | 'bool' | 'string[]' | 'object' | 'object[]';

export interface FieldDef {
  /** JSON 键名（与客户端字段逐字一致） */
  key: string;
  /** 中文标签 */
  label: string;
  type: FieldType;
  /** 缺省值：客户端未收到该字段时的兜底（写进生成结果，避免 Gson 拿到 null 崩） */
  fallback?: unknown;
  hint?: string;
  /** object / object[] 的子字段 */
  fields?: FieldDef[];
  /** 枚举可选值 */
  options?: string[];
  /** 上游可能出现的其它键名（解析时并入 key，生成时只写 key） */
  aliases?: string[];
}

/** 分组：编辑器左侧导航按这个顺序渲染 */
export interface FieldGroup {
  key: string;
  label: string;
  hint: string;
  fields: FieldDef[];
}

/** 组件开关（微信 / QQ / 钉钉 二级功能），来自 ComSwitch 静态表 */
export interface StrategyComponentMeta {
  id: number;
  appId: string;
  appName: string;
  /** 功能名 */
  label: string;
}

const DEVICE_SHUTDOWN: FieldDef = {
  key: 'deviceShutdown',
  label: '定时关机',
  type: 'object',
  hint: 'state=2 表示关闭该功能；workingDay 为周几的逗号串',
  fields: [
    { key: 'actionType', label: '动作类型', type: 'int', fallback: 0 },
    { key: 'startTime', label: '开始时间', type: 'string', fallback: '' },
    { key: 'endTime', label: '结束时间', type: 'string', fallback: '' },
    { key: 'workingDay', label: '生效星期', type: 'string', fallback: '' },
    { key: 'state', label: '状态', type: 'int', fallback: 2, hint: '2=关闭，1=开启' },
  ],
};

const STRATEGY: FieldDef = {
  key: 'strategy',
  label: '策略主体',
  type: 'object',
  hint: 'strategyId / strategyName / strategyType 是运维识别策略的唯一入口',
  fields: [
    { key: 'strategyId', label: '策略 ID', type: 'string', fallback: '' },
    { key: 'strategyName', label: '策略名称', type: 'string', fallback: '' },
    { key: 'strategyType', label: '策略类型', type: 'int', fallback: 0 },
    { key: 'dependentName', label: '依赖名称', type: 'string', fallback: '' },
    { key: 'otherUrl', label: '备用地址', type: 'string', fallback: '' },
    { key: 'machineBindFlag', label: '机器绑定标记', type: 'int', fallback: null },
    { key: 'parentBindState', label: '家长绑定状态', type: 'int', fallback: 0 },
    DEVICE_SHUTDOWN,
  ],
};

const STRATEGY_SOFTWARE_RULE: FieldDef = {
  key: 'strategySoftwareRule',
  label: '软件规则',
  type: 'object',
  hint: '安装/通知/浏览器/输入法等白名单，多值为逗号串',
  fields: [
    { key: 'defaultDesktopPackageName', label: '默认桌面', type: 'string', fallback: '' },
    { key: 'defaultBrowser', label: '默认浏览器', type: 'string', fallback: '' },
    { key: 'defaultInputtingMethod', label: '默认输入法', type: 'string', fallback: '' },
    { key: 'defaultVideoPlayer', label: '默认播放器', type: 'string', fallback: '' },
    { key: 'defaultOpenSoftwarePackageName', label: '默认打开方式', type: 'string', fallback: '' },
    { key: 'superPackageName', label: '超级权限包名', type: 'string', fallback: '' },
    { key: 'persistentPackageName', label: '常驻包名', type: 'string', fallback: '' },
    { key: 'prohibitOpenSoftwarePackageName', label: '禁止打开', type: 'string', fallback: '' },
    { key: 'installWhitePackageName', label: '允许安装', type: 'string', fallback: '' },
    { key: 'installSourcePackageName', label: '允许安装来源', type: 'string', fallback: '' },
    { key: 'notifyPackageName', label: '允许通知', type: 'string', fallback: '' },
    { key: 'notifyBlackPackageName', label: '禁止通知', type: 'string', fallback: '' },
    { key: 'bluetoothWhiteList', label: '蓝牙白名单', type: 'string', fallback: '' },
    { key: 'whiteWifiMacList', label: 'WiFi MAC 白名单', type: 'string', fallback: '' },
    { key: 'systemBrowserUrlWhiteList', label: '系统浏览器 URL 白名单', type: 'string', fallback: '' },
    {
      key: 'preferenceCustom',
      label: '偏好自定义（总配置）',
      type: 'string',
      fallback: '',
      // 这是整包设备管控配置的 JSON 文本，客户端 makePreference 解析成 PreferenceSettings。
      // 208 个字段（109 布尔 / 49 字符串 / 21 数值 / 6 列表 / 3 Map / 20 嵌套对象），
      // 分组表单见 preference-schema.ts；这里保留原始字符串类型，序列化不做任何改写。
      hint: `JSON 文本，${PREFERENCE_FIELD_COUNT} 个字段。表单见 preference-schema.ts，字段名错一个就不生效且不报错。`,
    },
    { key: 'networkMode', label: '网络模式', type: 'int', fallback: 1, hint: '客户端 Integer，缺省会拿到 null' },
  ],
};

const BIND_APP: FieldDef = {
  key: 'strategySoftware',
  label: '绑定应用',
  type: 'object[]',
  hint: '下发到设备应用市场的应用清单；packageName 必填',
  fields: [
    { key: 'packageName', label: '包名', type: 'string', fallback: '' },
    { key: 'name', label: '应用名', type: 'string', fallback: '' },
    { key: 'insideName', label: '内部名', type: 'string', fallback: '' },
    { key: 'softwareId', label: '应用 ID', type: 'string', fallback: '' },
    { key: 'versionName', label: '版本名', type: 'string', fallback: '' },
    { key: 'versionCode', label: '版本号', type: 'int', fallback: 0 },
    { key: 'versionDetails', label: '版本说明', type: 'string', fallback: '' },
    { key: 'url', label: '下载地址', type: 'string', fallback: '' },
    { key: 'localUrl', label: '本地地址', type: 'string', fallback: '' },
    { key: 'otherUrl', label: '备用地址', type: 'string', fallback: '' },
    { key: 'md5', label: 'MD5', type: 'string', fallback: '' },
    { key: 'logo', label: '图标', type: 'string', fallback: '' },
    { key: 'size', label: '大小(字节)', type: 'long', fallback: 0 },
    { key: 'info', label: '说明', type: 'string', fallback: '' },
    { key: 'autoRun', label: '自动运行', type: 'int', fallback: 0 },
    { key: 'isAutoInstall', label: '自动安装', type: 'int', fallback: 0 },
    { key: 'hideState', label: '隐藏状态', type: 'int', fallback: 0 },
    { key: 'deskState', label: '桌面状态', type: 'int', fallback: 0 },
    { key: 'lockVersion', label: '锁定版本', type: 'int', fallback: 0 },
    { key: 'recommend', label: '推荐', type: 'int', fallback: 0 },
    { key: 'downloadNum', label: '下载次数', type: 'int', fallback: 0 },
  ],
};

const NETWORK_WHITE: FieldDef = {
  key: 'strategySoftwareWhiteList',
  label: '应用联网白名单',
  type: 'object[]',
  hint: 'isDisableNetwork=true 表示断网；whiteList 为放行的域名/地址',
  fields: [
    { key: 'packageName', label: '包名', type: 'string', fallback: '' },
    { key: 'isDisableNetwork', label: '禁止联网', type: 'bool', fallback: false },
    { key: 'whiteList', label: '放行清单', type: 'string', fallback: '' },
  ],
};

const BROWSER_WHITE: FieldDef = {
  key: 'strategyBrowserWhiteList',
  label: '浏览器时段白名单',
  type: 'object[]',
  hint: 'useStartTime/useEndTime 形如 08:00:00，whiteUrlList 为逗号串',
  fields: [
    { key: 'whiteUrlList', label: 'URL 清单', type: 'string', fallback: '' },
    { key: 'useStartTime', label: '开始时间', type: 'string', fallback: '' },
    { key: 'useEndTime', label: '结束时间', type: 'string', fallback: '' },
  ],
};

const STRATEGY_COMPONENTS: FieldDef = {
  key: 'strategyComponents',
  label: '组件开关',
  type: 'object[]',
  hint: '微信/QQ/钉钉的二级功能开关；state 三态：0=恢复 1=整包禁用 2=精确禁用（见 component-switch.ts）',
  fields: [
    { key: 'StrategyComponentId', label: '组件 ID', type: 'int', fallback: 0, aliases: ['strategyComponentId'] },
    { key: 'appName', label: '应用', type: 'string', fallback: '', options: ['微信', 'QQ', '钉钉'] },
    {
      key: 'componentCode',
      label: '组件码',
      type: 'string',
      fallback: '',
      hint: 'state=2 时生效：要禁用的组件 id 逗号串（须属于该 appName）',
    },
    {
      key: 'state',
      label: '状态',
      type: 'string',
      fallback: '0',
      options: ['0', '1', '2'],
      hint: `0=${COMPONENT_MODE_LABELS[0]}；1=${COMPONENT_MODE_LABELS[1]}；2=${COMPONENT_MODE_LABELS[2]}`,
    },
  ],
};

const STRATEGY_DEVICE_INTERFACE: FieldDef = {
  key: 'strategyDeviceInterface',
  label: '设备接口',
  type: 'object',
  fields: [
    {
      key: 'deviceInterfaceFlagList',
      label: '设备接口白名单',
      type: 'string',
      fallback: '',
      // 语义见 device-interface.ts：这是「允许使用」的 id 清单，不是位开关。
      // 空串 = 72 项全部禁用（客户端 updateSafeSwitchList 先把 map 全置 true=禁用，
      // 再把清单内的置 false=可用）；缺失字段同样是全禁用。
      hint: `允许使用的接口 id 逗号串（1000-1071 共 ${DEVICE_INTERFACE_COUNT} 项）。空 = 全部禁用。`,
    },
  ],
};

const ORDER_TASK: FieldDef = {
  key: 'orderTask',
  label: '定时任务（单次）',
  type: 'object',
  fields: [
    {
      key: 'orderTaskDetails',
      label: '任务明细',
      type: 'object[]',
      fallback: [],
      fields: [
        { key: 'startTime', label: '开始时间', type: 'string', fallback: '' },
        { key: 'endTime', label: '结束时间', type: 'string', fallback: '' },
        { key: 'timesState', label: '状态', type: 'int', fallback: 0 },
        {
          key: 'repeatTaskTimesSoftwareLists',
          label: '应用时长',
          type: 'object[]',
          fallback: [],
          fields: [
            { key: 'softwarePackageName', label: '包名', type: 'string', fallback: '' },
            { key: 'useTime', label: '可用时长(分钟)', type: 'int', fallback: 0 },
          ],
        },
      ],
    },
  ],
};

const REPEAT_TASK: FieldDef = {
  key: 'repeatTimeTask',
  label: '定时任务（重复）',
  type: 'object',
  fields: [
    { key: 'timeTaskId', label: '任务 ID', type: 'string', fallback: '' },
    { key: 'repeatDay', label: '重复星期', type: 'string', fallback: '' },
    {
      key: 'repeatTimeTaskDetails',
      label: '任务明细',
      type: 'object[]',
      fallback: [],
      fields: [
        {
          key: 'repeatDayTimesList',
          label: '时段',
          type: 'object[]',
          fallback: [],
          fields: [
            { key: 'startTime', label: '开始时间', type: 'string', fallback: '' },
            { key: 'endTime', label: '结束时间', type: 'string', fallback: '' },
            { key: 'timesState', label: '状态', type: 'int', fallback: 0 },
            {
              key: 'repeatTaskTimesSoftwareLists',
              label: '应用时长',
              type: 'object[]',
              fallback: [],
              fields: [
                { key: 'softwarePackageName', label: '包名', type: 'string', fallback: '' },
                { key: 'useTime', label: '可用时长(分钟)', type: 'int', fallback: 0 },
              ],
            },
          ],
        },
      ],
    },
  ],
};

const SOFTWARE_TIME: FieldDef = {
  key: 'softwareTime',
  label: '应用可用时段',
  type: 'object',
  hint: '上游历史上给过单元素数组，解析时会被拍平成对象',
  fields: [
    { key: 'softwareTimeName', label: '方案名', type: 'string', fallback: '' },
    {
      key: 'details',
      label: '明细',
      type: 'object[]',
      fallback: [],
      fields: [
        { key: 'packageName', label: '包名', type: 'string', fallback: '' },
        { key: 'code', label: '编码', type: 'int', fallback: 0 },
        { key: 'cycle', label: '周期', type: 'string', fallback: '' },
        { key: 'time', label: '时段', type: 'string', fallback: '' },
        { key: 'useTime', label: '可用时长', type: 'int', fallback: 0 },
        { key: 'state', label: '状态', type: 'int', fallback: 0 },
        { key: 'detailState', label: '明细状态', type: 'int', fallback: 0 },
        { key: 'isFullDay', label: '全天', type: 'int', fallback: 0 },
        { key: 'lockWhitePackageName', label: '锁屏白名单', type: 'string', fallback: '' },
      ],
    },
  ],
};

const STOCKADE: FieldDef = {
  key: 'stockade',
  label: '电子围栏',
  type: 'object',
  fields: [
    { key: 'stockadeId', label: '围栏 ID', type: 'string', fallback: '' },
    {
      key: 'stockadeDetails',
      label: '围栏明细',
      type: 'object[]',
      fallback: [],
      fields: [
        { key: 'stockadeDetailId', label: '明细 ID', type: 'string', fallback: '' },
        { key: 'centerLatitude', label: '中心纬度', type: 'string', fallback: '' },
        { key: 'centerLongitude', label: '中心经度', type: 'string', fallback: '' },
        { key: 'stockadeRadius', label: '半径(米)', type: 'int', fallback: 0 },
        { key: 'polygonDetail', label: '多边形', type: 'string', fallback: '' },
        { key: 'startTime', label: '开始时间', type: 'string', fallback: '' },
        { key: 'endTime', label: '结束时间', type: 'string', fallback: '' },
        { key: 'repeatDay', label: '重复星期', type: 'string', fallback: '' },
        { key: 'stockadeState', label: '围栏状态', type: 'int', fallback: 0 },
        { key: 'detailState', label: '明细状态', type: 'int', fallback: 0 },
      ],
    },
  ],
};

const DESKTOP_THEME: FieldDef = {
  key: 'desktopTheme',
  label: '桌面主题',
  type: 'object',
  hint: '桌面布局与图标；softwares[].order 重复会让客户端排序错乱',
  fields: [
    { key: 'desktopThemeId', label: '主题 ID', type: 'string', fallback: '' },
    { key: 'desktopThemeName', label: '主题名', type: 'string', fallback: '' },
    { key: 'desktopThemeTitle', label: '主题标题', type: 'string', fallback: '' },
    { key: 'layoutId', label: '布局 ID', type: 'string', fallback: '' },
    { key: 'desktopThemeBackground', label: '主题背景', type: 'string', fallback: '' },
    { key: 'systemBackground', label: '系统背景', type: 'string', fallback: '' },
    { key: 'themeBackgroundColor', label: '背景色', type: 'string', fallback: '' },
    { key: 'desktopThemeIconNameColor', label: '图标文字色', type: 'string', fallback: '' },
    { key: 'deskWhiteApps', label: '桌面白名单', type: 'string', fallback: '' },
    { key: 'deskBlackApps', label: '桌面黑名单', type: 'string', fallback: '' },
    { key: 'deskWhiteDirs', label: '桌面白名单目录', type: 'string', fallback: '' },
    { key: 'options', label: '选项', type: 'string', fallback: '' },
    { key: 'appIconSize', label: '图标尺寸', type: 'int', fallback: 0 },
    { key: 'appTextSize', label: '文字尺寸', type: 'int', fallback: 0 },
    { key: 'isLightStatusBar', label: '浅色状态栏', type: 'int', fallback: 0 },
    { key: 'isLightNavigationBar', label: '浅色导航栏', type: 'int', fallback: 0 },
    { key: 'statusBarStyle', label: '状态栏样式', type: 'int', fallback: 16 },
    { key: 'navigationBarStyle', label: '导航栏样式', type: 'int', fallback: 16 },
    { key: 'plusState', label: '加号状态', type: 'int', fallback: 1 },
    {
      key: 'desktopLayout',
      label: '桌面布局',
      type: 'object',
      fields: [
        { key: 'desktopLayoutId', label: '布局 ID', type: 'string', fallback: '' },
        { key: 'desktopLayoutName', label: '布局名', type: 'string', fallback: '' },
        { key: 'desktopLayoutStyleCode', label: '样式码', type: 'string', fallback: '' },
        { key: 'layoutCode', label: '布局码', type: 'string', fallback: '' },
        { key: 'layoutContent', label: '布局内容', type: 'string', fallback: '' },
        { key: 'layoutType', label: '布局类型', type: 'int', fallback: 0 },
      ],
    },
    {
      key: 'softwares',
      label: '桌面图标',
      type: 'object[]',
      fallback: [],
      fields: [
        { key: 'desktopThemeSoftwareId', label: '图标 ID', type: 'string', fallback: '' },
        { key: 'desktopThemeSoftwarePackageName', label: '包名', type: 'string', fallback: '' },
        { key: 'desktopThemeSoftwareInsideName', label: '内部名', type: 'string', fallback: '' },
        { key: 'desktopThemeSoftwareCustomName', label: '自定义名', type: 'string', fallback: '' },
        { key: 'desktopThemeSoftwareInsideIcon', label: '内部图标', type: 'string', fallback: '' },
        { key: 'desktopThemeSoftwareCustomIcon', label: '自定义图标', type: 'string', fallback: '' },
        { key: 'desktopThemeId', label: '主题 ID', type: 'string', fallback: '' },
        { key: 'className', label: '类名', type: 'string', fallback: '' },
        { key: 'action', label: '动作', type: 'string', fallback: '' },
        { key: 'isControl', label: '是否管控', type: 'int', fallback: 0 },
        { key: 'order', label: '排序', type: 'int', fallback: 0 },
      ],
    },
  ],
};

/**
 * 15 个顶层字段，顺序即生成时的键顺序（客户端不依赖顺序，但人看 JSON 时稳定更好比对）。
 */
export const STRATEGY_FIELD_GROUPS: FieldGroup[] = [
  { key: 'core', label: '策略主体', hint: '策略身份与定时关机', fields: [STRATEGY] },
  { key: 'rules', label: '软件规则', hint: '安装/通知/浏览器等白名单', fields: [STRATEGY_SOFTWARE_RULE] },
  { key: 'apps', label: '应用与联网', hint: '绑定应用、联网白名单、浏览器时段', fields: [BIND_APP, NETWORK_WHITE, BROWSER_WHITE] },
  { key: 'components', label: '组件开关', hint: '微信/QQ/钉钉二级功能', fields: [STRATEGY_COMPONENTS] },
  { key: 'time', label: '时间与围栏', hint: '定时任务、可用时段、电子围栏', fields: [ORDER_TASK, REPEAT_TASK, SOFTWARE_TIME, STOCKADE] },
  { key: 'desktop', label: '桌面主题', hint: '桌面布局与图标', fields: [DESKTOP_THEME] },
  { key: 'misc', label: '其它', hint: '设备接口与杂项', fields: [STRATEGY_DEVICE_INTERFACE] },
];

/** 顶层杂项字段（不在分组里的） */
export const STRATEGY_MISC_FIELDS: FieldDef[] = [
  {
    key: 'randomNum',
    label: '随机数（变更戳）',
    type: 'long',
    fallback: 0,
    hint: '客户端用它判断"策略是否变了"；生成新策略时必须换值，否则设备不会重新应用',
  },
  { key: 'originalInterfaceList', label: '原始接口清单', type: 'string', fallback: '' },
  { key: 'boeyuInputList', label: '输入法清单', type: 'string[]', fallback: [] },
];

/** 扁平化的全部字段（含嵌套），供校验与路径查找 */
export function flattenFields(fields: FieldDef[] = allTopFields(), prefix = ''): Array<FieldDef & { path: string }> {
  const out: Array<FieldDef & { path: string }> = [];
  for (const f of fields) {
    const path = prefix ? `${prefix}.${f.key}` : f.key;
    out.push({ ...f, path });
    if (f.fields?.length) out.push(...flattenFields(f.fields, path));
  }
  return out;
}

function allTopFields(): FieldDef[] {
  return [...STRATEGY_FIELD_GROUPS.flatMap((g) => g.fields), ...STRATEGY_MISC_FIELDS];
}

/** 顶层字段名集合（用于"未知字段"告警） */
export const STRATEGY_TOP_LEVEL_KEYS: string[] = allTopFields().map((f) => f.key);

/**
 * 组件开关码表（ComSwitch.comMap，实测 23 项）。
 * appName 是客户端 `getAppIdByAppName` 认的三个中文名，改一个字就匹配不上。
 *
 * ⚠️ 修正记录（v0.9.8）：
 *   - 1009 原标「购物」，实测 comMap 里是 AppBrandUI00 → 小程序（页面）；
 *   - 1011 原标「小程序」，实测是 AppBrandLauncherUI → 小程序（入口）；
 *   - ID_WX_SHOPPING 常量存在但未进 comMap，即"购物"没有对应组件码。
 * 权威表在 component-switch.ts（含 Activity 数校验），此处保留向后兼容的扁平结构。
 */
export const STRATEGY_COMPONENTS_CATALOG: StrategyComponentMeta[] = [
  { id: 1001, appId: 'com.tencent.mm', appName: '微信', label: '朋友圈' },
  { id: 1002, appId: 'com.tencent.mm', appName: '微信', label: '视频号' },
  { id: 1003, appId: 'com.tencent.mm', appName: '微信', label: '直播' },
  { id: 1004, appId: 'com.tencent.mm', appName: '微信', label: '扫一扫' },
  { id: 1005, appId: 'com.tencent.mm', appName: '微信', label: '摇一摇' },
  { id: 1006, appId: 'com.tencent.mm', appName: '微信', label: '看一看' },
  { id: 1007, appId: 'com.tencent.mm', appName: '微信', label: '搜一搜' },
  { id: 1008, appId: 'com.tencent.mm', appName: '微信', label: '附近' },
  { id: 1009, appId: 'com.tencent.mm', appName: '微信', label: '小程序（页面）' },
  { id: 1010, appId: 'com.tencent.mm', appName: '微信', label: '游戏' },
  { id: 1011, appId: 'com.tencent.mm', appName: '微信', label: '小程序（入口）' },
  { id: 2001, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '空间好友动态' },
  { id: 2002, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '近场快传' },
  { id: 2003, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '直播' },
  { id: 2004, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '扫一扫' },
  { id: 2005, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '公众号' },
  { id: 2006, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '内置浏览器' },
  { id: 2007, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '小世界' },
  { id: 2008, appId: 'com.tencent.mobileqq', appName: 'QQ', label: '小程序' },
  { id: 3001, appId: 'com.alibaba.android.rimet', appName: '钉钉', label: '好友/圈子' },
  { id: 3002, appId: 'com.alibaba.android.rimet', appName: '钉钉', label: '看一看' },
  { id: 3003, appId: 'com.alibaba.android.rimet', appName: '钉钉', label: '小程序' },
  { id: 3004, appId: 'com.alibaba.android.rimet', appName: '钉钉', label: '内置浏览器' },
];

/** 组件 id → 元信息 */
export const STRATEGY_COMPONENT_BY_ID = new Map<number, StrategyComponentMeta>(
  STRATEGY_COMPONENTS_CATALOG.map((c) => [c.id, c]),
);

/** 别名 → 规范键名（解析时归一） */
export const CANONICAL_ALIASES: Record<string, string> = {
  strategyComponentId: 'StrategyComponentId',
  strategycomponentid: 'StrategyComponentId',
};

/** 客户端认的应用名（顺序即界面展示顺序） */
export const STRATEGY_APP_NAMES = ['微信', 'QQ', '钉钉'] as const;
