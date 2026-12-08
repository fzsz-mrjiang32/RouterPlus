# 策略模型修正说明（v0.9.8）

> 起因：v0.9.7 的策略编辑器是照 `getUserStrategy-策略模型逆向.md` 写的，没回查 dex 和服务端源码。
> 该文档有四处硬错，编辑器原样继承了。本文件记录实测结论与改动清单。
>
> 复核依据：`云管控_3.192.0.apk`（`com.boeyu.honor.launcher` 3.192.0，classes.dex 7.9MB / 11600 类），
> 用 androguard 反编译逐条核对，非文档转述。

## 一、四处纠正

### 1. 反查接口 `queryUserByDeviceKey` 被漏掉

原文档断言「客户端没有任何字段叫 deviceKey 的业务主键」「device_key 不能反查」。实测这条链是完整的：

```
LoginActivity
  deviceId = SafeController.getDeviceId(ctx)              // 16 位 hex
  UrlConstants.getMainUrl("user/queryUserByDeviceKey")    // 注意：没有 user/user/ 双前缀
  OkGo.post(...).params("deviceKey", EncryptUtils.encrypt(deviceId))
  → LoginActivity$8.onSuccess → GsonUtils.gsonToBean(resp, ...)
  → status != 200 时把 msg 直接显示在绑定状态文本上
```

服务端**早已实现**，只是编辑器没接：`packages/server/src/traffic/ygk-lookup.client.ts`
（`DEFAULT_YGK_LOOKUP_URL = 'https://s.boeyu.com/user/queryUserByDeviceKey'`，RSA 1024 PKCS#1 v1.5，117 字节/块）。

结论修正：
- `device_key` 参数确实是 RSA 密文（不可反解），但**客户端有明文 `deviceId`**，反查走的是它；
- 反查路径是 `user/queryUserByDeviceKey`，与 `getUserStrategy` 的 `user/user/` 双前缀**不同**；
- 响应 `data.uid` 才是主键，`token` 丢弃不存（与既有 `ygk-lookup` 一致）。

### 2. `preferenceCustom` 不是普通字符串

原实现：`{ key: 'preferenceCustom', label: '偏好自定义', type: 'string' }`，渲染成一个输入框。

实际它是整包设备管控配置的 JSON 文本：

```
StrategySoftwareRule.preferenceCustom (String)
  → SafeController.serverPolicyToLocal()
  → WebService.makePreference(String) → PreferenceSettings
  → 逐字段落地到 SafePolicy
```

`PreferenceSettings` 实测 **208 个实字段**：

| 类型 | 数量 |
|---|---|
| boolean | 109 |
| String | 49 |
| int / long | 21 |
| List | 6 |
| Map | 3 |
| 嵌套对象 | 20 |

其中 4 个是 `Boolean` 包装类型（`allowRepairTime` / `disableNoInternetDialog` / `powerSettings` / `unavailableSsidRule`），
允许 `true / false / null` 三态，不能强转 `false`。

### 3. `deviceInterfaceFlagList` 语义完全反了

原实现：`type: 'string'`，hint 写「客户端按位解析」。

实测（`SafeSwitch` + `SafeController`）：

```java
// SafeSwitch.<clinit>
const/16 v0, 72                        // 72 项
ids = fill-array-data → 1000..1071
names = 72 个中文名，下标对齐

// SafeController.makeSafeSwitchMap()
for (id : ids) map.put(id, true);      // 全部 true

// SafeController.updateSafeSwitchList(map, flagList)
ids = strToIntSet(flagList, ",")       // 空串 / null → null
for (e : map) e.setValue(true);        // ① 全部置 true
for (id : ids) map.put(id, false);     // ② 清单内置 false

// SafeController.isSafeDisabled(id)
b = map.get(id);
return b == null ? true : b;           // 缺省 true
```

value 的含义是「是否禁用」。所以：

| 输入 | 结果 |
|---|---|
| 清单里出现的 id | `false` → **可用** |
| 不在清单里的 id | 保持 `true` → **禁用** |
| 字段缺失 / 空串 | `strToIntSet` 返回 null → 跳过 ② → **72 项全部禁用** |

**即：这是「允许使用」的白名单，默认全锁、显式放行。** 不是位开关，也不是「默认全开」。

这也解释了仓库种子数据里那条 `flagList = 1001..1099` 的规则为何叫「全功能」——
把 id 都列进白名单就是全开。顺带修掉该种子的两个问题：真实范围是 `1000..1071`，
它写成了 `1001..1099`（99 项，越界 28 个、漏了 1000）。

### 4. 组件开关 `state` 是三态，不是二态

原实现 `normalizeComponentState()` 把所有值压成 `'0' / '1'`，注释写「1=禁用」。

实测 `SafeController$42.run()`：

```java
if (!isAppInstalled(pkg)) continue;
switch (mode) {
  case 0: restoreAppCom(pkg);                       // 恢复该应用全部二级功能
  case 1: disableThirdCom(comp);                    // 整包禁用（comList 被忽略）
  case 2: restoreAppCom(pkg);                       // 先恢复
          if (hasValue(comList)) 再逐项禁用          // 再按 componentCode 精确禁用
}
```

`mode = StringUtils.stringToInt(state, 0)`，缺省 0。

| state | 行为 |
|---|---|
| `0` | 恢复（放开全部） |
| `1` | 整包禁用 |
| `2` | 恢复后按 `componentCode` 逐项禁用 |

**旧实现把 `2` 归一成 `1`，语义从「精确禁用某几项」放大成「整包禁用」**——
静默扩大管控范围，属于事故级缺陷。

另修正码表两处标签：

| id | 原标签 | 实测 |
|---|---|---|
| 1009 | 购物 | `AppBrandUI00` → 小程序（页面） |
| 1011 | 小程序 | `AppBrandLauncherUI` → 小程序（入口） |

`ID_WX_SHOPPING` 常量存在但**未进 `comMap`**，即「购物」没有对应组件码。码表实为 23 项，但 1009 不是购物。

## 二、改动清单

### 新增文件

| 文件 | 内容 |
|---|---|
| `src/strategy/device-interface.ts` | 72 项开关、21 组分组、白名单语义的解析/序列化/展开/自检 |
| `src/strategy/preference-schema.ts` | 208 字段、11 组、类型校验、未知键检出、JSON 双视图支持 |
| `src/strategy/component-switch.ts` | 23 项码表（含 Activity 数）、三态建模、记录级校验 |
| `src/strategy/strategy-lookup.ts` | `queryUserByDeviceKey` 桥接（复用既有 ygk-lookup，带 5 分钟 LRU 缓存） |
| `test/strategy-editor-fixes.spec.ts` | 38 个回归测试 |

### 修改文件

| 文件 | 改动 |
|---|---|
| `src/strategy/strategy-schema.ts` | 三个字段的 type/hint/options 修正；码表 1009/1011 标签；引入新模块 |
| `src/strategy/strategy.service.ts` | `normalizeComponentState` 保留 `'2'`；`validatePolicy` 新增白名单与 preferenceCustom 校验 |

以上改动已直接落到本仓库 `packages/server/src/strategy/` 与 `packages/web/src/`，无需再应用补丁。

## 三、编辑器落地（v0.9.8 已实现）

### 设备接口页（72 项）

- 按 21 个分组渲染折叠面板，每项一个 Switch；
- **面板顶部必须写明「勾选 = 允许使用；全不勾 = 全部禁用」**，这是最容易误操作的地方；
- 提交时 `collapseDeviceInterfaceFlags(勾选的 id)` → 逗号串；全不勾输出空串；
- 空串时给黄色警示条：客户端会锁死全部 72 项接口。

### preferenceCustom 页

- 左树 11 个分组，右侧表单；109 个布尔用 Switch，49 个字符串/21 个数值用输入框；
- 20 个嵌套对象与 3 个 Map 只给 JSON 子视图，不做深度表单；
- 顶部一个「原始 JSON」Tab，与表单双向同步（失焦 600ms 回写，与现有 JSON 页一致）；
- 保存前跑 `parsePreferenceCustom()`，把 `unknownKeys` / `typeMismatches` 显示成行内错误。

### 组件开关页

- 三个 Tab（微信 / QQ / 钉钉），每项一个三态选择器：
  `恢复` / `整包禁用` / `精确禁用（勾选组件码）`；
- 选「精确禁用」时才展开该应用的组件码勾选（避免跨应用选错）；
- 选「整包禁用」时清空 `componentCode`（客户端本来也会忽略，留着只会误导）。

### 反查入口

- 策略详情页「反查归属」按钮，输入 16 位设备号（明文，不是 RSA 密文）；
- 命中后展示 `displayName` + `organName`，把 `accountKey`（uid）挂到策略上；
- 输入 RSA 密文/uid/姓名时给明确提示，不发请求（`normalizeLookupInput` 已处理）；
- 5 分钟缓存，避免反复打厂商接口；端点只从服务端 `AppConfig.deviceLookupUrl` 取，GraphQL 不接受前端传 URL。

### 历史数据排查（只读）

```bash
pnpm --filter server audit:strategy            # 人读输出
pnpm --filter server audit:strategy -- --json # 机器可读
```

扫描 `StrategyTemplate` 原稿/草稿与最近 500 条 `getUserStrategy` 流量（可用 `--traffic N` 调整），
重点列出 `state='1'` 但 `componentCode` 非空的可疑记录——这批最可能是旧版把 `state=2` 压成 `1` 后留下的。
脚本只读，不写库。

## 四、待确认

1. `desktopTheme.desktopLayout` 在 `DesktopTheme` 里是对象（`DesktopLayout`，含 `desktopLayoutId` /
   `desktopLayoutName` / `desktopLayoutStyleCode` / `layoutCode` / `layoutContent` / `layoutType`），
   原文档标成字符串。已按实测对象处理，UI 上暂未展开子表单。
2. `originalInterfaceList`（`String`）与 `deviceInterfaceFlagList` 的关系：前者解析成
   `originalSafeSwitches`，推测是厂商出厂白名单（用于「恢复默认」）。语义未完全确认，
   编辑器暂不暴露写入口。
3. `PreferenceSettings` 里 20 个嵌套对象的子字段结构尚未逐个展开（如 `storagePolicy`、`wifiApConfig`）。
   目前只做类型校验（必须是对象）与 JSON 子视图，未做深度表单。
