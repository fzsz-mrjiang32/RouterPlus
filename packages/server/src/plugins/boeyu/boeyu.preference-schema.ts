/**
 * preferenceCustom 展开模型（208 个字段）—— 服务端唯一事实来源。
 *
 * 逆向依据：云管控 3.192.0（com.boeyu.honor.launcher）
 *   ServerSafePolicy$StrategySoftwareRule.preferenceCustom : String
 *     ↓ SafeController.serverPolicyToLocal()
 *   WebService.makePreference(String) → PreferenceSettings
 *     ↓ 逐字段落地到 SafePolicy / SafeController
 *
 * 关键事实（v0.9.7 之前的编辑器全部漏掉）：
 *   1. preferenceCustom **不是普通字符串**，是整包设备管控总配置的 JSON 序列化文本；
 *   2. 解析失败/缺字段时客户端拿不到值就走默认，误写一个字段名不生效也不会报错——
 *      所以编辑器必须做字段名白名单校验，不能让人自由发挥；
 *   3. 208 个字段里有 109 个布尔、49 个字符串、21 个数值、6 个列表、3 个 Map、
 *      20 个嵌套对象。全量渲染成单行输入框等于不可用，必须分组；
 *   4. 四个字段是 `Boolean`（包装类型）而非 `boolean`：allowRepairTime / disableNoInternetDialog /
 *      powerSettings / unavailableSsidRule。这三态语义（true/false/缺省）要保留 null，不能强转 false。
 *
 * 字段名大小写与客户端 Gson 逐字一致，**改名即失效且不报错**。
 */

/** preferenceCustom 字段类型 */
export type PreferenceFieldType =
  | 'bool'      // boolean
  | 'bool?'     // Boolean（包装类型，允许 null）
  | 'str'       // String
  | 'num'       // int / long
  | 'list'      // List
  | 'map'       // Map<String,?>
  | 'object';   // 嵌套对象（结构见 PreferenceNestedObjects）

export interface PreferenceFieldDef {
  /** JSON 键名（与客户端字段逐字一致） */
  key: string;
  /** 中文标签 */
  label: string;
  type: PreferenceFieldType;
}

export interface PreferenceGroup {
  key: string;
  label: string;
  fields: PreferenceFieldDef[];
}

/** 分组表（编辑器按此渲染 11 个折叠面板） */
export const PREFERENCE_GROUPS: PreferenceGroup[] = [
  {
    key: 'app',
    label: '应用管理',
    fields: [
      { key: 'appLock', label: '应用锁', type: 'bool' },
      { key: 'disableAppStore', label: '禁用应用市场', type: 'bool' },
      { key: 'hideAppStoreIcon', label: '隐藏应用市场图标', type: 'bool' },
      { key: 'hideApps', label: '隐藏应用', type: 'str' },
      { key: 'unhideApps', label: '取消隐藏应用', type: 'str' },
      { key: 'suspendApps', label: '冻结应用', type: 'str' },
      { key: 'unsuspendApps', label: '解冻应用', type: 'str' },
      { key: 'smartApps', label: '智能应用', type: 'str' },
      { key: 'singleApp', label: '单一应用模式', type: 'str' },
      { key: 'autoInstallApps', label: '自动安装应用', type: 'str' },
      { key: 'autoUninstallApps', label: '自动卸载应用', type: 'str' },
      { key: 'installBlockApps', label: '禁止安装应用', type: 'str' },
      { key: 'disabledUninstallApps', label: '禁止卸载应用', type: 'str' },
      { key: 'disallowRunningApps', label: '禁止运行应用', type: 'str' },
      { key: 'controlDisabledApps', label: '受控禁用应用', type: 'str' },
      { key: 'appMenuBlockApps', label: '屏蔽应用菜单', type: 'str' },
      { key: 'forceEnableApps', label: '强制启用应用', type: 'str' },
      { key: 'forceEnable', label: '强制启用', type: 'str' },
      { key: 'fixPermissionApps', label: '固定权限应用', type: 'str' },
      { key: 'popupTrustApps', label: '弹窗信任应用', type: 'str' },
      { key: 'quickLaunchApp', label: '快捷启动应用', type: 'str' },
      { key: 'shortcutStartApp', label: '快捷方式启动应用', type: 'str' },
      { key: 'accessControlApp', label: '访问控制应用', type: 'str' },
      { key: 'appOpsRules', label: '应用操作规则', type: 'list' },
      { key: 'appMeasureManagementUI', label: '应用计量管理界面', type: 'bool' },
      { key: 'disableChainStartApps', label: '禁止链式启动', type: 'str' },
      { key: 'disableAppContextMenu', label: '禁用应用长按菜单', type: 'bool' },
      { key: 'blockThirdMdmApp', label: '拦截第三方 MDM 应用', type: 'bool' },
      { key: 'enableInstaller', label: '允许安装器', type: 'bool' },
      { key: 'uploadAppLevel', label: '上报应用层级', type: 'num' },
      { key: 'useAppRawIcon', label: '使用应用原始图标', type: 'bool' },
      { key: 'uploadAppLogo', label: '上报应用图标', type: 'bool' },
    ],
  },
  {
    key: 'desktop',
    label: '桌面与外观',
    fields: [
      { key: 'desktopShortcut', label: '桌面快捷方式', type: 'bool' },
      { key: 'hiddenLauncherIcons', label: '隐藏桌面图标', type: 'str' },
      { key: 'rawLauncher', label: '原生桌面', type: 'bool' },
      { key: 'fullRawLauncher', label: '完全原生桌面', type: 'bool' },
      { key: 'forceDefaultLauncher', label: '强制默认桌面', type: 'bool' },
      { key: 'systemLauncherState', label: '系统桌面状态', type: 'num' },
      { key: 'hideDesktopClock', label: '隐藏桌面时钟', type: 'bool' },
      { key: 'hideDesktopTime', label: '隐藏桌面时间', type: 'bool' },
      { key: 'hideDesktopTitleBar', label: '隐藏桌面标题栏', type: 'bool' },
      { key: 'hideDesktopUser', label: '隐藏桌面用户', type: 'bool' },
      { key: 'hideDisabledDeskApp', label: '隐藏已禁用桌面应用', type: 'bool' },
      { key: 'showBattery', label: '显示电量', type: 'bool' },
      { key: 'hideQuickToolBar', label: '隐藏快捷工具栏', type: 'bool' },
      { key: 'hideQuickSwitches', label: '隐藏快捷开关', type: 'str' },
      { key: 'disableQuickTools', label: '禁用快捷工具', type: 'bool' },
      { key: 'hideMessage', label: '隐藏消息', type: 'bool' },
      { key: 'hideAgreement', label: '隐藏协议', type: 'bool' },
      { key: 'organizationName', label: '组织名称', type: 'str' },
      { key: 'localMsgPush', label: '本地消息推送', type: 'bool' },
      { key: 'notificationRingtone', label: '通知铃声', type: 'str' },
    ],
  },
  {
    key: 'network',
    label: '网络',
    fields: [
      { key: 'disableWifi', label: '禁用 WiFi', type: 'bool' },
      { key: 'forceDisableWifi', label: '强制关闭 WiFi', type: 'bool' },
      { key: 'disableMobileData', label: '禁用移动数据', type: 'bool' },
      { key: 'disableWifiAp', label: '禁用 WiFi 热点', type: 'bool' },
      { key: 'disableWifiSettings', label: '禁用 WiFi 设置', type: 'bool' },
      { key: 'customWifiSettings', label: '自定义 WiFi 设置', type: 'bool' },
      { key: 'forceSsidRule', label: '强制 SSID 规则', type: 'bool' },
      { key: 'unavailableSsids', label: '不可用 SSID', type: 'str' },
      { key: 'unavailableSsidRule', label: '不可用 SSID 规则', type: 'bool?' },
      { key: 'deviceTrustWifiAp', label: '信任 WiFi 热点', type: 'str' },
      { key: 'wifiApConfig', label: 'WiFi 热点配置', type: 'object' },
      { key: 'wifiSleepPolicy', label: 'WiFi 休眠策略', type: 'num' },
      { key: 'allowResetNetwork', label: '允许重置网络', type: 'bool' },
      { key: 'disableNoInternetDialog', label: '禁用无网络提示', type: 'bool?' },
    ],
  },
  {
    key: 'security',
    label: '安全与锁屏',
    fields: [
      { key: 'lockScreenText', label: '锁屏文案', type: 'str' },
      { key: 'userLockScreenText', label: '用户锁屏文案', type: 'str' },
      { key: 'lockScreenDisableTouch', label: '锁屏禁止触摸', type: 'bool' },
      { key: 'forcePowerLock', label: '强制电源锁', type: 'bool' },
      { key: 'disableCaptureScreen', label: '禁止截屏', type: 'bool' },
      { key: 'disableCameraUI', label: '禁用相机界面', type: 'bool' },
      { key: 'cameraBlackApps', label: '相机黑名单', type: 'str' },
      { key: 'cameraWhiteApps', label: '相机白名单', type: 'str' },
      { key: 'disableClipboard', label: '禁用剪贴板', type: 'bool' },
      { key: 'disableDrawOverlays', label: '禁用悬浮窗', type: 'bool' },
      { key: 'sdCardWriteProtect', label: 'SD 卡写保护', type: 'bool' },
      { key: 'usbDeviceLock', label: 'USB 设备锁', type: 'bool' },
      { key: 'usbMode', label: 'USB 模式', type: 'str' },
      { key: 'disableScreenGuard', label: '禁用屏幕保护', type: 'bool' },
      { key: 'screenGuardPolicy', label: '屏幕保护策略', type: 'object' },
      { key: 'screenReader', label: '屏幕朗读', type: 'bool' },
      { key: 'disableEmergencyBackup', label: '禁用紧急备份', type: 'bool' },
      { key: 'disableAntiVirus', label: '禁用杀毒', type: 'bool' },
      { key: 'disableModifyAccounts', label: '禁止修改账户', type: 'bool' },
      { key: 'syncThirdUser', label: '同步第三方用户', type: 'bool' },
      { key: 'userRestriction', label: '用户限制', type: 'str' },
    ],
  },
  {
    key: 'perm',
    label: '权限',
    fields: [
      { key: 'allowPerms', label: '允许权限', type: 'list' },
      { key: 'denyPerms', label: '拒绝权限', type: 'list' },
      { key: 'lockPerms', label: '锁定权限', type: 'list' },
      { key: 'autoGrantPermission', label: '自动授予权限', type: 'bool' },
      { key: 'forceOpenPermUI', label: '强制打开权限界面', type: 'bool' },
      { key: 'checkLocationPerm', label: '检查定位权限', type: 'bool' },
    ],
  },
  {
    key: 'settings',
    label: '系统设置与界面',
    fields: [
      { key: 'disableAboutApp', label: '禁用关于应用', type: 'bool' },
      { key: 'disableAboutDevice', label: '禁用关于设备', type: 'bool' },
      { key: 'disableFeedback', label: '禁用反馈', type: 'bool' },
      { key: 'disableFileBrowser', label: '禁用文件浏览', type: 'bool' },
      { key: 'disableSettingsSearch', label: '禁用设置搜索', type: 'bool' },
      { key: 'disableSystemLauncherUI', label: '禁用系统桌面界面', type: 'bool' },
      { key: 'disableMagazineScreen', label: '禁用杂志锁屏', type: 'bool' },
      { key: 'disableDefaultAppSettings', label: '禁用默认应用设置', type: 'bool' },
      { key: 'disableMediaControl', label: '禁用媒体控制', type: 'bool' },
      { key: 'disableBindApplet', label: '禁用绑定小程序', type: 'bool' },
      { key: 'hideBindApplet', label: '隐藏绑定小程序', type: 'bool' },
      { key: 'disableTelevisionFuns', label: '禁用电视功能', type: 'str' },
      { key: 'disableFuns', label: '禁用功能', type: 'str' },
      { key: 'disableComponents', label: '禁用组件', type: 'str' },
      { key: 'hideSystemSettingsItem', label: '隐藏系统设置项', type: 'str' },
      { key: 'retainSystemSettingsItem', label: '保留系统设置项', type: 'str' },
      { key: 'settingsItem', label: '设置项', type: 'str' },
      { key: 'removeUserSettings', label: '移除用户设置', type: 'str' },
      { key: 'hideUserSettings', label: '隐藏用户设置', type: 'bool' },
      { key: 'hideUserUI', label: '隐藏用户界面', type: 'str' },
      { key: 'hideDeviceFields', label: '隐藏设备字段', type: 'str' },
      { key: 'hideOtherDeviceInfo', label: '隐藏其它设备信息', type: 'bool' },
      { key: 'hideSwitchMode', label: '隐藏切换模式', type: 'bool' },
      { key: 'hideExitLogin', label: '隐藏退出登录', type: 'bool' },
      { key: 'hideExitAdmin', label: '隐藏退出管理', type: 'bool' },
      { key: 'openModeSwitches', label: '开放模式开关', type: 'str' },
      { key: 'lockSettingsPrefs', label: '锁定设置项', type: 'object' },
      { key: 'statusBarPolicy', label: '状态栏策略', type: 'object' },
      { key: 'disableScreenOff', label: '禁用熄屏', type: 'bool' },
      { key: 'disablePowerSuperEntry', label: '禁用电源超级入口', type: 'bool' },
      { key: 'disableOtaUpgrade', label: '禁用 OTA 升级', type: 'bool' },
      { key: 'disableUpdatePolicy', label: '禁用策略更新', type: 'bool' },
      { key: 'disableStopMsgClient', label: '禁用停止消息客户端', type: 'bool' },
      { key: 'disableStopSogouIme', label: '禁用停止搜狗输入法', type: 'bool' },
      { key: 'disableWiredProjection', label: '禁用有线投屏', type: 'bool' },
      { key: 'disableSimCard', label: '禁用 SIM 卡', type: 'bool' },
    ],
  },
  {
    key: 'location',
    label: '定位',
    fields: [
      { key: 'forceOpenGps', label: '强制开启 GPS', type: 'bool' },
      { key: 'gpsModeOnly', label: '仅 GPS 模式', type: 'bool' },
      { key: 'gpsTimeout', label: 'GPS 超时(ms)', type: 'num' },
      { key: 'locationInterval', label: '定位间隔(ms)', type: 'num' },
      { key: 'realtimeLocInterval', label: '实时定位间隔(ms)', type: 'num' },
      { key: 'loggerLocInterval', label: '日志定位间隔(ms)', type: 'num' },
      { key: 'manualGetDeviceId', label: '手动获取设备号', type: 'bool' },
    ],
  },
  {
    key: 'display',
    label: '显示与屏幕',
    fields: [
      { key: 'densityDpi', label: '屏幕密度 DPI', type: 'num' },
      { key: 'screenOffTimeout', label: '熄屏超时(ms)', type: 'num' },
      { key: 'screenOrientation', label: '屏幕方向', type: 'num' },
      { key: 'defaultNavigation', label: '默认导航方式', type: 'num' },
      { key: 'navigationType', label: '导航类型', type: 'num' },
      { key: 'shortcutMode', label: '快捷模式', type: 'num' },
      { key: 'deviceType', label: '设备类型', type: 'num' },
      { key: 'backgroundScroll', label: '后台滚动', type: 'bool' },
      { key: 'thirdWebView', label: '第三方 WebView', type: 'bool' },
      { key: 'hookSettings', label: 'Hook 设置', type: 'num' },
    ],
  },
  {
    key: 'storage',
    label: '存储与清理',
    fields: [
      { key: 'autoClearDirs', label: '自动清理目录', type: 'object' },
      { key: 'fileClearPolicy', label: '文件清理策略', type: 'object' },
      { key: 'clearDownloadDir', label: '清理下载目录', type: 'bool' },
      { key: 'freezeDirs', label: '冻结目录', type: 'str' },
      { key: 'freezeMode', label: '冻结模式', type: 'bool' },
      { key: 'storagePolicy', label: '存储策略', type: 'object' },
      { key: 'storageLockPolicy', label: '存储锁定策略', type: 'object' },
    ],
  },
  {
    key: 'runtime',
    label: '运行与系统参数',
    fields: [
      { key: 'global_settings', label: '全局 settings', type: 'map' },
      { key: 'secure_settings', label: 'secure settings', type: 'map' },
      { key: 'system_settings', label: 'system settings', type: 'map' },
      { key: 'invokes', label: '调用列表', type: 'list' },
      { key: 'prefsArgs', label: '偏好参数', type: 'list' },
      { key: 'policyCache', label: '策略缓存', type: 'bool' },
      { key: 'openDO', label: '开启 DeviceOwner', type: 'bool' },
      { key: 'hookStartOption', label: 'Hook 启动选项', type: 'object' },
      { key: 'hookStartOptionEx', label: 'Hook 启动选项(扩展)', type: 'object' },
      { key: 'taskStartPolicy', label: '任务启动策略', type: 'object' },
      { key: 'activityStartPolicy', label: 'Activity 启动策略', type: 'object' },
      { key: 'autoWakeup', label: '自动唤醒', type: 'bool' },
      { key: 'backRunning', label: '后台运行', type: 'bool' },
      { key: 'backService', label: '后台服务', type: 'bool' },
      { key: 'stopAppResumeLog', label: '停止应用恢复日志', type: 'bool' },
      { key: 'logcatEnabled', label: '启用 logcat', type: 'bool' },
      { key: 'logcatStorageTime', label: 'logcat 保留时长', type: 'num' },
      { key: 'printLogger', label: '打印日志', type: 'bool' },
      { key: 'autoUploadErrorLog', label: '自动上报错误日志', type: 'bool' },
      { key: 'canCancelCrashWarning', label: '可取消崩溃警告', type: 'bool' },
      { key: 'enableMultiUser', label: '启用多用户', type: 'bool' },
      { key: 'autoRemoveUsers', label: '自动移除用户', type: 'bool' },
      { key: 'uninstallOnExit', label: '退出时卸载', type: 'num' },
      { key: 'forceInstallSource', label: '强制安装来源', type: 'bool' },
      { key: 'forceInstallType', label: '强制安装类型', type: 'num' },
      { key: 'standbyInstallType', label: '待机安装类型', type: 'num' },
      { key: 'forceUpdateApp', label: '强制更新应用', type: 'bool' },
      { key: 'forceReadApps', label: '强制读取应用', type: 'bool' },
      { key: 'forceActiveHem', label: '强制激活 HEM', type: 'bool' },
      { key: 'forceTimeZone', label: '强制时区', type: 'str' },
      { key: 'chargeRange', label: '充电范围', type: 'str' },
      { key: 'disconnectTimeout', label: '断连超时', type: 'num' },
      { key: 'shutdownBattery', label: '关机电量阈值', type: 'num' },
      { key: 'powerSaveMode', label: '省电模式', type: 'bool' },
      { key: 'powerSettings', label: '电源设置', type: 'bool?' },
      { key: 'allowModifyTime', label: '允许修改时间', type: 'bool' },
      { key: 'allowRepairTime', label: '允许修复时间', type: 'bool?' },
      { key: 'trustIccid', label: '信任 ICCID', type: 'str' },
      { key: 'trustImsi', label: '信任 IMSI', type: 'str' },
      { key: 'trustUsbDevices', label: '信任 USB 设备', type: 'str' },
      { key: 'accountLogin', label: '账号登录', type: 'bool' },
      { key: 'enableRefreshUser', label: '启用刷新用户', type: 'bool' },
      { key: 'enableParentControl', label: '启用家长控制', type: 'bool' },
      { key: 'enableParentControlApp', label: '启用家长控制应用', type: 'bool' },
      { key: 'useDAVersion', label: '使用 DA 版本', type: 'bool' },
    ],
  },
  {
    key: 'advanced',
    label: '高级与厂商特性',
    fields: [
      { key: 'superCode', label: '超级密码', type: 'object' },
      { key: 'quickSuperAdmin', label: '快捷超级管理员', type: 'bool' },
      { key: 'regionConfig', label: '区域配置', type: 'object' },
      { key: 'vivoPhotoWater', label: 'vivo 照片水印', type: 'object' },
      { key: 'watemarkOption', label: '水印选项', type: 'object' },
      { key: 'C30ClassroomEnabled', label: 'C30 课堂模式', type: 'bool' },
      { key: 'hwAppGuard', label: '华为应用卫士', type: 'bool' },
      { key: 'hwEduCenter', label: '华为教育中心', type: 'bool' },
      { key: 'hwSystemManager', label: '华为系统管家', type: 'bool' },
      { key: 'ddControl', label: '钉钉管控', type: 'bool' },
    ],
  },
];

/** 全部字段扁平列表（208 项） */
export const PREFERENCE_FIELDS: PreferenceFieldDef[] = PREFERENCE_GROUPS.flatMap((g) => g.fields);

/** 字段名 → 定义 */
export const PREFERENCE_FIELD_BY_KEY = new Map<string, PreferenceFieldDef>(
  PREFERENCE_FIELDS.map((f) => [f.key, f]),
);

/** 字段总数（断言用） */
export const PREFERENCE_FIELD_COUNT = 208;

/**
 * 嵌套对象的子字段。
 * 这些字段在 preferenceCustom 里是**对象**而不是标量，编辑器默认只暴露 JSON 子视图，
 * 不做深度表单（结构复杂且各机型差异大）。此处列出已知子字段，供校验时放行与提示。
 */
export const PREFERENCE_NESTED_OBJECTS: Record<string, string[]> = {
  // v0.11.2：从 APK 的 Gson 模型逐类补齐（此前为空数组，子字段完全靠盲写）
  wifiApConfig: ['bssid', 'password', 'ssid'],
  screenGuardPolicy: ['password', 'type'],
  lockSettingsPrefs: ['global', 'secure', 'system', 'map'],
  statusBarPolicy: ['customWifi', 'hideBright', 'hideVolume', 'modules', 'removeSystemIds', 'retainSystemIds', 'showNickName'],
  autoClearDirs: ['dirs', 'types'],
  fileClearPolicy: ['dirs', 'timerMode', 'delay', 'reset'],
  storagePolicy: ['fullClear', 'lowFreeSpace', 'interval'],
  storageLockPolicy: ['enabled', 'interval', 'usedPercent'],
  hookStartOption: ['action', 'blockComs', 'className', 'hookRegex', 'packageName', 'trustComs', 'trustMode', 'uri'],
  hookStartOptionEx: ['blockComs', 'trustComs'],
  taskStartPolicy: ['blockApps', 'mode', 'trustApps'],
  activityStartPolicy: ['blockComs', 'trustComs'],
  superCode: ['enabled', 'seedUpdate', 'digits', 'window', 'timeStep'],
  regionConfig: ['lockDevice', 'delayWarning', 'continueTrace', 'clientWarning', 'clientWarningDuration', 'localLogger'],
  vivoPhotoWater: ['cust_text1', 'cust_text2', 'policy', 'show_datetime', 'show_device_name', 'show_location'],
  watemarkOption: ['color2', 'text', 'size', 'xSpace', 'ySpace', 'color', 'angle'],
};

/** 已知的 Map 类型字段（值结构自由，编辑器只做 JSON 校验） */
export const PREFERENCE_MAP_FIELDS = ['global_settings', 'secure_settings', 'system_settings'] as const;

/** 已知的 List 类型字段 */
export const PREFERENCE_LIST_FIELDS = ['allowPerms', 'denyPerms', 'lockPerms', 'invokes', 'prefsArgs', 'appOpsRules'] as const;

/** 包装类型 Boolean 字段（允许 true / false / null 三态） */
export const PREFERENCE_NULLABLE_BOOL_FIELDS = [
  'allowRepairTime',
  'disableNoInternetDialog',
  'powerSettings',
  'unavailableSsidRule',
] as const;

/** 解析结果 */
export interface ParsedPreferenceCustom {
  /** 解析成功的数据；失败时为 null */
  value: Record<string, unknown> | null;
  /** 原始文本 */
  raw: string;
  /** 是否为空（空串/缺省 → 客户端用默认配置） */
  empty: boolean;
  /** 解析错误（JSON 语法错时） */
  error: string | null;
  /** 未知字段名（不在 208 个白名单内，写下去客户端会忽略） */
  unknownKeys: string[];
  /** 类型不符的字段 */
  typeMismatches: Array<{ key: string; expected: PreferenceFieldType; actual: string }>;
}

function typeNameOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * 解析 preferenceCustom 文本。
 *
 * 容错策略（与客户端 Gson 行为对齐）：
 *   - 空串 / null / undefined → empty:true，value:null（客户端走默认配置）
 *   - JSON 语法错 → error 有值，value:null（客户端同样会解析失败并走默认，不能静默吞掉）
 *   - 顶层必须是对象，数组/标量一律判错
 */
export function parsePreferenceCustom(raw: unknown): ParsedPreferenceCustom {
  const text = raw === null || raw === undefined ? '' : String(raw);
  const base: ParsedPreferenceCustom = {
    value: null, raw: text, empty: false, error: null, unknownKeys: [], typeMismatches: [],
  };
  if (!text.trim()) return { ...base, empty: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ...base, error: `JSON 语法错误：${(e as Error).message}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...base, error: `preferenceCustom 顶层必须是对象，实际是 ${typeNameOf(parsed)}` };
  }

  const obj = parsed as Record<string, unknown>;
  const unknownKeys: string[] = [];
  const typeMismatches: Array<{ key: string; expected: PreferenceFieldType; actual: string }> = [];

  for (const [k, v] of Object.entries(obj)) {
    const def = PREFERENCE_FIELD_BY_KEY.get(k);
    if (!def) {
      unknownKeys.push(k);
      continue;
    }
    const actual = typeNameOf(v);
    const ok = isPreferenceValueOfType(def.type, v);
    if (!ok) typeMismatches.push({ key: k, expected: def.type, actual });
  }

  return { ...base, value: obj, unknownKeys, typeMismatches };
}

/** 判断某值是否符合给定字段类型（null 仅对 bool? 与 object 放行） */
export function isPreferenceValueOfType(type: PreferenceFieldType, v: unknown): boolean {
  switch (type) {
    case 'bool':
      return typeof v === 'boolean';
    case 'bool?':
      return typeof v === 'boolean' || v === null;
    case 'str':
      return typeof v === 'string';
    case 'num':
      return typeof v === 'number' && Number.isFinite(v);
    case 'list':
      return Array.isArray(v);
    case 'map':
    case 'object':
      return v !== null && typeof v === 'object' && !Array.isArray(v);
    default:
      return false;
  }
}

/**
 * 序列化回字符串。保持键序稳定（按 PREFERENCE_FIELDS 声明顺序，未知键排末尾），
 * 便于策略 diff 与 randomNum 变更判定。
 */
export function serializePreferenceCustom(obj: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const def of PREFERENCE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(obj, def.key)) ordered[def.key] = obj[def.key];
  }
  for (const k of Object.keys(obj)) {
    if (!Object.prototype.hasOwnProperty.call(ordered, k)) ordered[k] = obj[k];
  }
  return JSON.stringify(ordered);
}

/**
 * 把 preferenceCustom 展开成 11 组 { group, fields:[{key,label,type,value}] }，
 * 供表单渲染。缺失字段 value 为 undefined（不是 false），避免把"未配置"误显示成"已关闭"。
 */
export function expandPreferenceCustom(raw: unknown): Array<{
  key: string;
  label: string;
  fields: Array<PreferenceFieldDef & { value: unknown }>;
}> {
  const parsed = parsePreferenceCustom(raw);
  const obj = parsed.value ?? {};
  return PREFERENCE_GROUPS.map((g) => ({
    key: g.key,
    label: g.label,
    fields: g.fields.map((f) => ({
      ...f,
      value: Object.prototype.hasOwnProperty.call(obj, f.key) ? obj[f.key] : undefined,
    })),
  }));
}

/**
 * 从表单收拢回 preferenceCustom 字符串。
 * 只写入"有值"的字段：undefined 一律跳过，避免把 208 个字段全塞进去撑大策略包
 * （客户端对缺失字段有默认值，不需要补全）。
 */
export function collapsePreferenceCustom(values: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return serializePreferenceCustom(out);
}

/**
 * 一致性自检：字段总数、重复键、类型非法项。
 * 返回问题列表，空数组表示通过。
 */
export function auditPreferenceCatalog(): string[] {
  const problems: string[] = [];
  const seen = new Map<string, number>();
  for (const g of PREFERENCE_GROUPS) {
    for (const f of g.fields) {
      seen.set(f.key, (seen.get(f.key) ?? 0) + 1);
    }
  }
  for (const [k, n] of seen) {
    if (n > 1) problems.push(`字段 ${k} 重复出现 ${n} 次`);
  }
  if (PREFERENCE_FIELDS.length !== PREFERENCE_FIELD_COUNT) {
    problems.push(`字段总数 ${PREFERENCE_FIELDS.length} ≠ ${PREFERENCE_FIELD_COUNT}`);
  }
  const boolCount = PREFERENCE_FIELDS.filter((f) => f.type === 'bool').length;
  if (boolCount !== 109) problems.push(`布尔字段数 ${boolCount} ≠ 109`);
  // v0.11.2：嵌套对象字段也是 APK 事实来源，不允许再留空数组
  for (const f of PREFERENCE_FIELDS.filter((x) => x.type === 'object')) {
    const children = PREFERENCE_NESTED_OBJECTS[f.key];
    if (!children?.length) problems.push(`嵌套对象 ${f.key} 缺少子字段定义`);
  }
  return problems;
}
