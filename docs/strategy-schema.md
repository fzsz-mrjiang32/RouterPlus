# getUserStrategy 策略模型（客户端逆向 + 编辑器实现）

> 来源：`云管控_3.192.0.apk`（14 MB，classes.dex 7.9 MB / 11600 类）反编译。
> 关键类：`com.boeyu.launcher.manage.control.ServerSafePolicy`（响应模型）、
> `ComSwitch`（组件码表）、`SafeSwitch`（72 项设备接口码表）、`PreferenceSettings`（总配置）、
> `SafeController`（策略落地）、`UrlConstants`（接口表）。
> 代码侧对应 `packages/server/src/strategy/` 下的 `strategy-schema.ts` / `device-interface.ts` /
> `preference-schema.ts` / `component-switch.ts`。
>
> **v0.9.8 修订**：本文件此前有四处硬错（反查接口漏写、`preferenceCustom` 当普通字符串、
> `deviceInterfaceFlagList` 语义反了、`state` 当二态），已按 dex 实测逐条改正。
> 修订记录见 `strategy-patch/CHANGES.md`。

## 1. 接口

| 用途 | 路径 | 鉴权 |
|---|---|---|
| 安全策略（登录后） | `POST user/user/getUserStrategy` | 带 token |
| 初始化策略（登录前） | `POST platformUser/getUserStrategyNoToken` | 无 token |
| **按设备号反查绑定用户** | **`POST user/queryUserByDeviceKey`** | **无 token（绑定前调用）** |
| 设备号登录 | `POST user/userLoginByDeviceKey` | 无 token |

> ⚠️ 注意路径前缀不统一：`getUserStrategy` 是 `user/user/` 双前缀，
> 而 `queryUserByDeviceKey` / `userLoginByDeviceKey` 只有 `user/` 单前缀。写错就是 404。

其他相关接口（同一套信封）：

| 用途 | 路径 |
|---|---|
| 用户状态 | `user/user/getUserStatus` |
| 设备状态 | `user/user/selectDeviceState` |
| 设备策略（时段） | `common/selectUseTimeByDevice` |
| 退出管控校验 | `user/user/userLogoutControl` |
| 上报设备信息 | `user/uploadDeviceInfo` |

`getUserStrategy` 返回 `{ status, msg, data }`，`data` 反序列化为 `ServerSafePolicy`。

## 2. 反查接口 `queryUserByDeviceKey`（v0.9.8 新增）

客户端调用链（`LoginActivity` 绑定页）：

```
deviceId = SafeController.getDeviceId(ctx)                  // 16 位大写 hex
if (TextUtils.isEmpty(deviceId)) → 弹窗提示，return
url = UrlConstants.getMainUrl("user/queryUserByDeviceKey")
OkGo.post(url)
    .params("deviceKey", EncryptUtils.encrypt(deviceId))    // RSA 密文
    .execute(LoginActivity$8)
```

回调处理（`LoginActivity$8.onSuccess`）：

- `GsonUtils.gsonToBean(body, ...)` 返回 null → `showServerError()`
- `status != 200` → 把 `msg` 直接显示在绑定状态文本上
- `status == 200` → 显示绑定成功，用 `val$deviceId` 拼提示文案

协议细节（服务端 `packages/server/src/traffic/ygk-lookup.client.ts` 已实现，**不要重写**）：

| 项 | 值 |
|---|---|
| 方法 | `POST`，`application/x-www-form-urlencoded` |
| body 字段 | `deviceKey` / `jsonDevice` / `extraInfo`，三个都 RSA 加密后 base64 |
| 加密 | RSA 1024bit PKCS#1 v1.5（type 02），117 字节/块，自定义分块头 `u32be` |
| deviceId 派生 | `md5(hw).slice(8,24).toUpperCase()`，hw 三分支 `S_serial` / `M_mac` / `A_androidId` |
| 响应 | `{ status: 200, data: { uid, userName, name, organName, token, ... } }` |
| 主键 | **`uid`**（32 位 hex），`userName` / `name` 仅展示，`token` 丢弃不存 |
| 默认端点 | `https://s.boeyu.com/user/queryUserByDeviceKey` |

## 3. 身份字段（客户端视角）

| 线索 | 来源 | 形态 | 能否反查 |
|---|---|---|---|
| `uid` | 反查/登录响应 `data.uid` | 32 位 hex | 是（主键） |
| `userName` | 登录/状态响应 | `FZ4779118240` | 展示用 |
| `deviceId` | `SafeController.getDeviceId()` | 16 位大写 hex | **是（反查入参）** |
| `device_key` 参数 | 请求参数 | RSA 密文（~172 字符 base64） | 否（不可反解） |

结论：**`uid` 是策略归属主键**；`deviceId` 是反查入口（明文，可用）；
加密 `deviceKey` 一律不落库（`persistableDeviceKey`）。

## 4. `ServerSafePolicy` 字段表

15 个顶层字段。**键名大小写与客户端 Gson 字段逐字一致，改名即失效。**

| 字段 | 类型 | 说明 |
|---|---|---|
| `strategy` | object | 策略主体 |
| `strategySoftwareRule` | object | 软件规则（含 `preferenceCustom` 总配置） |
| `strategySoftware` | object[] | 绑定应用（`BindApp`，21 字段） |
| `strategySoftwareWhiteList` | object[] | 应用联网白名单（`NetworkWhite`） |
| `strategyBrowserWhiteList` | object[] | 浏览器时段白名单（`BrowserWhite`） |
| `strategyComponents` | object[] | 微信/QQ/钉钉二级功能开关 |
| `strategyDeviceInterface` | object | 设备接口白名单（72 项） |
| `orderTask` | object | 单次定时任务 |
| `repeatTimeTask` | object | 重复定时任务 |
| `softwareTime` | object | 应用可用时段 |
| `stockade` | object | 电子围栏 |
| `desktopTheme` | object | 桌面主题与图标 |
| `randomNum` | long | 变更戳：不变则客户端认为策略没变 |
| `originalInterfaceList` | string | 出厂接口清单（逗号串） |
| `boeyuInputList` | string[] | 输入法清单 |

### 4.1 `strategy`

`strategyId` / `strategyName` / `strategyType`(int) / `dependentName` / `otherUrl` /
`machineBindFlag`(Integer) / `parentBindState`(int) / `deviceShutdown`(object)

`deviceShutdown`：`actionType`(int)、`startTime`、`endTime`、`workingDay`、`state`(int，2=关闭，1=开启)

### 4.2 `strategySoftwareRule`

`defaultDesktopPackageName`、`defaultBrowser`、`defaultInputtingMethod`、`defaultVideoPlayer`、
`defaultOpenSoftwarePackageName`、`superPackageName`、`persistentPackageName`、
`prohibitOpenSoftwarePackageName`、`installWhitePackageName`、`installSourcePackageName`、
`notifyPackageName`、`notifyBlackPackageName`、`bluetoothWhiteList`、`whiteWifiMacList`、
`systemBrowserUrlWhiteList`、**`preferenceCustom`（见第 5 节）**、`networkMode`(Integer，默认 1)

### 4.3 `strategySoftware[]`（`BindApp`，实测 21 字段）

`packageName`、`name`、`insideName`、`softwareId`、`versionName`、`versionCode`(int)、`versionDetails`、
`url`、`localUrl`、`otherUrl`、`md5`、`logo`、`size`(long)、`info`、
`autoRun`(int)、`isAutoInstall`(int)、`hideState`(int)、`deskState`(int)、`lockVersion`(int)、
`recommend`(int)、`downloadNum`(int)

### 4.4 `strategySoftwareWhiteList[]`（`NetworkWhite`）

`packageName`、`isDisableNetwork`(bool)、`whiteList`（放行的域名/地址串）

### 4.5 `strategyBrowserWhiteList[]`（`BrowserWhite`）

`whiteUrlList`、`useStartTime`、`useEndTime`（`HH:mm:ss`）

### 4.6 `strategyComponents[]`（组件开关）

`StrategyComponentId`（**首字母大写**）、`appName`、`componentCode`、`state`

- `appName` 只认三个中文名：`微信` / `QQ` / `钉钉`（`ComSwitch.getAppIdByAppName`）；
  写错 → 返回 null → 整条被丢弃，**开关静默失效**。
- `componentCode` 是"要禁用的组件 id 逗号串"（`state=2` 时生效）。
- `state` 是**三态字符串**，见 4.7。

### 4.7 `state` 三态（v0.9.8 修正）

`SafeController$42.run()` 的实际分支：

| state | `ThirdComponent.mode` | 客户端行为 |
|---|---|---|
| `"0"` | 0 | `restoreAppCom(pkg)` — 恢复该应用全部二级功能 |
| `"1"` | 1 | `disableThirdCom(comp)` — 整包禁用，`componentCode` 被忽略 |
| `"2"` | 2 | 先 `restoreAppCom(pkg)`，再按 `componentCode` 逐项禁用 |

`mode = StringUtils.stringToInt(state, 0)`，缺省 0。

兼容的历史写法：`"1"` / `"true"` / `"yes"` / `"on"` → 1；`"0"` / `"false"` / `"no"` / `"off"` / 空 → 0；
`"2"` / `2` → 2；无法识别 → 0。

> ⚠️ `state=2` 绝不能被归一成 `1`。那会把"精确禁用某几项"放大成"整包禁用"。

### 4.8 组件码表（`ComSwitch.comMap`，实测 23 项）

| id | 应用 | 功能 | 对应 Activity 数 |
|---|---|---|---|
| 1001 | 微信 | 朋友圈 | 2 |
| 1002 | 微信 | 视频号 | 2 |
| 1003 | 微信 | 直播 | 1 |
| 1004 | 微信 | 扫一扫 | 1 |
| 1005 | 微信 | 摇一摇 | 1 |
| 1006 | 微信 | 看一看 | 1 |
| 1007 | 微信 | 搜一搜 | 1 |
| 1008 | 微信 | 附近 | 1 |
| 1009 | 微信 | **小程序（页面）** `AppBrandUI00` | 1 |
| 1010 | 微信 | 游戏 | 2 |
| 1011 | 微信 | **小程序（入口）** `AppBrandLauncherUI` | 2 |
| 2001 | QQ | 空间好友动态 | 4 |
| 2002 | QQ | 近场快传 | 1 |
| 2003 | QQ | 直播 | 2 |
| 2004 | QQ | 扫一扫 | 2 |
| 2005 | QQ | 公众号 | 3 |
| 2006 | QQ | 内置浏览器 | 1 |
| 2007 | QQ | 小世界 | 2 |
| 2008 | QQ | 小程序 | 1 |
| 3001 | 钉钉 | 好友/圈子 | 2 |
| 3002 | 钉钉 | 看一看 | 1 |
| 3003 | 钉钉 | 小程序 | 1 |
| 3004 | 钉钉 | 内置浏览器 | 1 |

> 修正：1009 原标"购物"（错，`ID_WX_SHOPPING` 常量存在但未进 `comMap`，购物没有码）；
> 1011 原标"小程序"（实为小程序入口）。

## 5. `preferenceCustom`（208 字段总配置）

`StrategySoftwareRule.preferenceCustom` 是 **JSON 字符串**，不是普通文本：

```
preferenceCustom (String)
  → SafeController.serverPolicyToLocal()
  → WebService.makePreference(String) → PreferenceSettings
  → 逐字段落地到 SafePolicy（disabledUninstallApps 等）
```

`PreferenceSettings` 实测 208 个实字段：

| 类型 | 数量 | 说明 |
|---|---|---|
| `boolean` | 109 | 各种 disable*/hide*/force* 开关 |
| `String` | 49 | 包名列表、文案、配置串 |
| `int` / `long` | 21 | dpi、超时、类型码 |
| `List` | 6 | `allowPerms` / `denyPerms` / `lockPerms` / `invokes` / `prefsArgs` / `appOpsRules` |
| `Map` | 3 | `global_settings` / `secure_settings` / `system_settings` |
| 嵌套对象 | 20 | `storagePolicy` / `wifiApConfig` / `statusBarPolicy` / `superCode` 等 |

4 个字段是 `Boolean`（包装类型，允许 null）：`allowRepairTime`、`disableNoInternetDialog`、
`powerSettings`、`unavailableSsidRule`。

分组与中文标签见 `packages/server/src/strategy/preference-schema.ts`（11 组）。

> 关键：字段名写错客户端**不报错、静默忽略**。编辑器必须做白名单校验。

## 6. `strategyDeviceInterface.deviceInterfaceFlagList`（72 项）

`SafeSwitch.<clinit>` 里 `ids = 1000..1071`（`const/16 v0, 72`），`names` 是 72 个中文名，下标对齐。

`SafeController` 的落地逻辑：

```java
makeSafeSwitchMap()          : for (id : ids) map.put(id, true)
updateSafeSwitchList(m, s)   : ids = strToIntSet(s, ",")     // 空串/null → null
                               for (e : m) e.setValue(true)  // ① 全置 true
                               for (id : ids) m.put(id, false) // ② 清单内置 false
isSafeDisabled(id)           : b = m.get(id); return b == null ? true : b
```

value 语义是**「是否禁用」**，所以：

| 情况 | 结果 |
|---|---|
| id 在清单里 | `false` → 允许使用 |
| id 不在清单里 | `true` → 禁用 |
| 字段缺失 / 空串 | 全部 `true` → **72 项全部禁用** |

**结论：`deviceInterfaceFlagList` 是「允许使用」的白名单，默认全锁、显式放行。**

72 项中文名（客户端原文，不可翻译）：

```
1000 调试 / 1001 adb / 1002 mtp / 1003 定位 / 1004 蓝牙 / 1005 相机 / 1006 home键 /
1007 back键 / 1008 recent键 / 1009 外置sd卡 / 1010 状态栏 / 1011 电源键短按 /
1012 电源键长按 / 1013 音量键 / 1014 通话 / 1015 短信 / 1016 录音 / 1017 导航栏 /
1018 显示设置菜单 / 1019 安装未知应用 / 1020 恢复出厂设置 / 1021 飞行模式 / 1022 移动网络 /
1023 wifi高级设置 / 1024 系统设置 / 1025 系统升级 / 1026 锁屏密码 / 1027 sim卡 /
1028 通知栏 / 1029 任意安装应用 / 1030 文件分享 / 1031 网络共享 / 1032 滑动锁屏 /
1033 NFC / 1034 红外 / 1035 OTG / 1036 省电模式 / 1037 系统浏览器 / 1038 手动截屏 /
1039 应用详情 / 1040 多窗口 / 1041 悬浮导航 / 1042 安全模式 / 1043 设置壁纸 /
1044 原生桌面 / 1045 应用控制 / 1046 简洁用户界面 / 1047 隐藏应用市场标签 /
1048 设备所有者 / 1049 隐私设置 / 1050 电脑模式 / 1051 卸载模式(作废) / 1052 后台运行 /
1053 悬浮图标 / 1054 动态应用图标 / 1055 卸载预装应用 / 1056 启用错误警告 /
1057 启用实时定位 / 1058 APN / 1059 VPN / 1060 账号登录 / 1061 任意启动应用 /
1062 全局状态栏 / 1063 全局锁屏密码 / 1064 切换模式 / 1065 SD卡升级 / 1066 摄像头 /
1067 应用分身 / 1068 星闪 / 1069 远程桌面 / 1070 隐私空间 / 1071 应用市场
```

## 7. 时间与围栏

- `orderTask.orderTaskDetails[]`：`startTime`、`endTime`、`timesState`、`repeatTaskTimesSoftwareLists[]`
- `repeatTimeTask`：`timeTaskId`、`repeatDay`、`repeatTimeTaskDetails[].repeatDayTimesList[]`
- `softwareTime`：`softwareTimeName`、`details[]`（`packageName`、`code`、`cycle`、`time`、`useTime`、
  `state`、`detailState`、`isFullDay`、`lockWhitePackageName`）
- `stockade`：`stockadeId`、`stockadeDetails[]`（`stockadeDetailId`、`centerLatitude`、
  `centerLongitude`、`stockadeRadius`、`polygonDetail`、`startTime`、`endTime`、`repeatDay`、
  `stockadeState`、`detailState`）

## 8. `desktopTheme`

`desktopThemeId`、`desktopThemeName`、`desktopThemeTitle`、`layoutId`、`desktopThemeBackground`、
`systemBackground`、`themeBackgroundColor`、`desktopThemeIconNameColor`、`deskWhiteApps`、
`deskBlackApps`、`deskWhiteDirs`、`options`、`appIconSize`(int)、`appTextSize`(int)、
`isLightStatusBar`(int)、`isLightNavigationBar`(int)、`statusBarStyle`(int，默认 16)、
`navigationBarStyle`(int，默认 16)、`plusState`(int，默认 1)、
**`desktopLayout`（对象，不是字符串）**、`softwares[]`

`desktopLayout` 子字段：`desktopLayoutId`、`desktopLayoutName`、`desktopLayoutStyleCode`、
`layoutCode`、`layoutContent`、`layoutType`(int)

`softwares[]`（`Software`）：`desktopThemeSoftwareId`、`desktopThemeSoftwarePackageName`、
`desktopThemeSoftwareInsideName`、`desktopThemeSoftwareCustomName`、
`desktopThemeSoftwareInsideIcon`、`desktopThemeSoftwareCustomIcon`、`desktopThemeId`、
`className`、`action`、`isControl`(int)、`order`(int)

## 9. 上游不一致（编辑器已吸收）

1. `strategyComponents[].StrategyComponentId` 首字母大写 —— 别的字段都是小驼峰，只有它是 PascalCase。
   输入侧兼容 `strategyComponentId`，输出一律写 `StrategyComponentId`。
2. `state` 三态 + 四种历史字符串写法 —— 归一成 `"0"` / `"1"` / `"2"`，**`2` 必须保留**。
3. `softwareTime` 既可能是对象，也可能是单元素数组 —— 解析时拍平成对象。
4. `desktopTheme.desktopLayout` 是对象，原文档误标为字符串。

## 10. 生成新策略时的硬约束

| 约束 | 原因 |
|---|---|
| `randomNum` 必须换值 | 客户端用它判断策略是否变化，不变就不重新应用 |
| `strategySoftwareRule.networkMode` 不能缺 | 客户端是 `Integer`，缺省拿到 `null` 会空指针 |
| `strategyComponents[].appName` 必须是中文三名 | `getAppIdByAppName` 按字符串匹配，写错整条被丢弃 |
| `desktopTheme.softwares[].order` 不能重复 | 重复会让桌面图标顺序错乱 |
| `strategySoftware[].packageName` 必填 | 空包名下发后在设备侧无意义 |
| `deviceInterfaceFlagList` 为空要先确认 | 空 = 72 项全禁用，通常不是本意 |
| `preferenceCustom` 字段名必须在 208 白名单内 | 写错客户端静默忽略，不报错 |
| `state=2` 时 `componentCode` 不能空 | 空会被客户端退化成"恢复全部"，与意图相反 |

## 11. 控制台用法

1. 侧栏「策略」→ 从流量导入（填流量记录 id）或粘贴 JSON；
2. 表单页改字段；组件开关单独一页（按微信/QQ/钉钉三 Tab，三态选择器）；
   设备接口单独一页（21 组 72 项勾选，勾选=允许）；
3. `preferenceCustom` 提供分组表单 + 原始 JSON 双视图，208 字段分组见 `preference-schema.ts`；
4. 策略详情页可「反查归属」：填 16 位设备号 → `queryUserByDeviceKey` → 带出 uid/姓名/组织；
5. JSON 页可直接改原文，失焦 600ms 后回写表单；
6. 点「生成新策略」→ 服务端规范化 + 换 `randomNum` + 校验，结果在「生成结果」页看差异；
7. 「保存模板」把原稿与草稿一起存库，下次接着改。

接口：`strategyCatalog` / `parseStrategy` / `generateStrategy` / `diffStrategy` /
`strategyFromTraffic` / `strategyTemplates` / `createStrategyTemplate` / `updateStrategyTemplate` /
`deleteStrategyTemplate`。
