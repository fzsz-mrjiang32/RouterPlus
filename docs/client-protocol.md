# 客户端接口协议（boeyu 云管控 · launcher 3.192.0）

本文是 **`com.boeyu.honor.launcher` 客户端与服务端之间的 HTTP 协议说明**，用于本仓库的规则改写、流量观测与联调。

内容来源：APK 反编译（`com.boeyu.launcher.net.*`、`com.boeyu.launcher.user.*`、`com.boeyu.launcher.encrypt.*`）与真机抓包交叉验证。
路径、参数名、加密方式、状态码分支都直接来自实现代码；数据结构取自对应的 Gson 模型类（字段名即 JSON key）。

> v0.11.2 起，`UserPolicy` / `PreferenceSettings` 的字段目录（含嵌套对象子字段）与组件开关码表都放在
> `packages/server/src/plugins/boeyu/`，`src/strategy/` 只保留兼容转发；新增字段只改插件里的表。

> 与 `packages/server/config/protocol.yaml` 的关系：yaml 是运行时用的**最小事实集**（路径、需要观测的字段、登录失效码），本文是**完整协议参考**。两者冲突时以本文为准，并回头修 yaml。

---

## 1. 总览

### 1.1 服务端地址

| 用途 | 常量 | 值 |
| --- | --- | --- |
| 业务接口 | `UrlConstants.URL` | `https://s.boeyu.com/` |
| 日志上报 | `UrlConstants.LOG_URL` | `https://logs.boeyu.com/boeyuLog/` |
| 长连接 | `UrlConstants.BOEYU_SOCKET_URL` | `wss://s.boeyu.com/websocket/` |
| 文件下载 | `UrlConstants.getFileUrl()` | 由全局策略 `fileBaseUrl` 决定，缺省走 OSS 公网域名 |
| OSS 上传凭证 | `UrlConstants.STS_SERVER_URL` | `https://s.boeyu.com/user/user/getOssUploadKey` |

业务接口的 URL 一律是 `getMainUrl(path) = URL + path`，即 **`https://s.boeyu.com/` 直接拼相对路径**，没有 `/api` 之类的前缀。

> **部署影响**：日志域和业务域是**两个不同的 Host**。要让客户端完整跑通，网关必须同时接管 `s.boeyu.com` 与 `logs.boeyu.com`（本仓库的「站点」就是按 Host 匹配的，两个站点各自配一条即可）。

### 1.2 一次请求的完整形态

```
POST /user/user/getUserStatus HTTP/1.1
Host: s.boeyu.com
Authorization: 8f3c...（userToken 原文，无 Bearer 前缀）
Content-Type: application/x-www-form-urlencoded
Content-Length: 0
```

三点容易踩坑：

1. **绝大多数接口是表单 POST**（OkGo 的 `.params()` 默认编码为 `application/x-www-form-urlencoded`），不是 JSON。只有文件上传用 `multipart` 或裸字节。写规则匹配 `body` 时按表单串处理，别按 JSON 解析。
2. **认证头叫 `Authorization`，值是 token 原文**（`Constants.TOKEN = "Authorization"`），没有 `Bearer`。客户端取的是 `UserPrefs.getToken()` → `UserInfo.userToken`。
3. 少数接口**不带 token**（登录、按设备号查绑定用户、管控状态上报），它们靠 `deviceKey` / `deviceId` 定位设备。

### 1.3 与本仓库的对应

| 协议概念 | 本仓库落点 |
| --- | --- |
| 登录类接口 | `protocol.yaml → sessionEndpoints`，响应落 `Session` 表 |
| `Authorization` 令牌 | `Session.authToken` / `tokenHash`，普通请求即可续会话（`touchByAuthToken`） |
| `status=101` | `protocol.yaml → statusEndpoint`，命中即清空该令牌绑定 |
| 响应改写 | 规则引擎按 `path` + `method` 匹配，改写 JSON 字段 |

---

## 2. 通用约定

### 2.1 传输

- HTTP/1.1，OkHttp（OkGo 封装），默认 keep-alive、支持 gzip。
- **明文 HTTP 是可用形态**：客户端只在服务器地址不是 `https://` 时才跳过证书校验（见 README「已知限制」），所以中间层用 http 承接、由客户端「自愿」跳过校验，是这套协议允许的形态。
- 超时：OkGo 默认连接 10s / 读写 10s；登录类请求带 `retryCount(3)`。

### 2.2 认证

| 方式 | 用法 | 典型接口 |
| --- | --- | --- |
| `Authorization: <userToken>` | 登录后所有用户态接口 | `getUserStatus`、`getUserStrategy`、`lockScreen`、`updateUserControlState` |
| 无认证 + `deviceKey` | 登录前、设备维度 | `queryUserByDeviceKey`、`userLoginByDeviceKey`、`updateControlState` |
| 无认证 + `deviceId` + `userId` | 日志上报 | `boeyuLog/*` |

`userToken` 在**登录响应**里一次性下发（`data.userToken`），客户端存进 `UserPrefs`（`LoginStorage.saveUser`）。服务端换发新令牌时客户端不会主动感知——下一次 `getUserStatus` 才会发现并更新。

### 2.3 响应信封

所有接口统一三层结构（`com.boeyu.launcher.bean.HttpResult`）：

```json
{ "status": 200, "msg": "success", "data": { } }
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | int | 业务状态码，`200` 才算成功；缺省 `-1` |
| `msg` | string | 提示文案，**失败时客户端会直接 Toast 给用户**，所以要写人话 |
| `data` | object/array/null | 业务数据，结构随接口而定 |

`data` 为 `null` 时 `status` 仍可能是 200（例如「策略未变化」以外的空结果），客户端必须自己判空。

### 2.4 状态码语义

| status | 含义 | 客户端行为 |
| --- | --- | --- |
| `200` | 成功 | 正常处理 `data` |
| `101` | **登录失效 / 设备未绑定用户** | `getUserStatus` 里命中即 `logoffUser(msg)`：清 token、清策略、杀任务、重启 launcher |
| `401` | 未认证（通用） | 仅提示，**不会**自动登出 |
| `606` | 策略未变化（仅 `getUserStrategy`） | 沿用本地缓存策略，不刷新 |
| 其它 | 业务错误 | Toast `msg`（`msg` 为空时显示「未知错误」） |

> **这是本协议最容易搞错的一点**：登录失效的判据是 **`101`，不是 401**。客户端代码里只有 `status == 101 && msg != null` 会触发登出；401 只弹提示。网关若把失效响应改成 401，客户端会一直卡在「在线」状态反复重试。

### 2.5 幂等与重试

- 登录类（`userLoginBy*`）`retryCount(3)`，其余默认不重试。
- 客户端每 60s 轮询一次 `getUserStatus`（`BACK_MONITOR_INTERVAL`），后台驻留超过 300s 会重启 launcher（`BACK_MONITOR_TIMEOUT`）。
- 策略拉取走「版本号」增量：请求带 `randomNum`（上次的 `data.randomNum`），服务端未变化时返回 `606`。

---

## 3. 字段加密

客户端的敏感字段不是明文传的。**同一份 `EncryptUtils` 有三种编码**，别混用。

### 3.1 RSA 容器格式（`EncryptUtils.encrypt`）

算法：`RSA/ECB/PKCS1Padding`，**1024 位**公钥，输出再做 Base64。

明文按 **117 字节**分块（117 = 128 − 11，PKCS#1 v1.5 的填充开销），然后拼成一个自定义容器：

```
明文长度 ≤ 117：
    int32be(1) || RSA(明文)                       // 单块，块数写 1

明文长度 > 117：
    int32be(blockCount) || ( int32be(len_i) || RSA(block_i) ) * blockCount
    blockCount = ceil(len / 117)
```

注意两点：

- 头部那个 int 是**块数**，不是长度；单块时写 `1`。
- 每块前还有一个 `int32be(密文长度)`（1024 位密钥固定 128 字节）。

解密侧（服务端）按同样规则反向读：读块数 → 逐块读长度 → 逐块私钥解密 → 拼接。

**公钥**（X.509 SubjectPublicKeyInfo 的 DER，十六进制，无 PEM 头尾；下面每行都是一整串，不要按显示宽度折行）：

```
# 生产（s.boeyu.com）
30819F300D06092A864886F70D010101050003818D0030818902818100CFD3A487560511C77D20F563D94E63BAF95454C0AF4D882E1197B7808677FFDB5B7AE107A06D7CCA66A5CC07A57BF93CD0FD15B36D374FCC69DFE696B99F39D13C2A179F80E3339796594C5B25DC9B6508201558389020B3115BC3A2F9E4D1B0F8FC385AA1333958E6326DE884197C4B81A94C49F47CA5E129ACD94896320210203010001

# 本地部署（LOCAL_PUBLIC_KEY）
30819F300D06092A864886F70D010101050003818D00308189028181009AF272A66A21A38814BF76416FFA25F7639C50693B1E284ED6CA4D1C130A85405520C05862E14FCC32A8829BCC4B28EDA512FF4B9ABCA45D8F00084CE9F1D7849C4CC201B7047D6BEE2B2B5ECEC3EDFFB3D52C0D4E40E10A23E22FC589F53A18D82ED81E49ABA10DB2AE8693B5A52A035826A9309F9D3E3AF95D3C7A2726EAE90203010001
```

用到的字段：

| 参数 | 加密方式 | 明文内容 |
| --- | --- | --- |
| `deviceKey` | RSA | 设备唯一号（`DeviceInfo.id`） |
| `jsonDevice` | RSA | 设备信息 JSON（见 5.4） |
| `extraInfo` | RSA | 登录附加信息 JSON（见 5.4） |
| `userName` | RSA | 账号 |
| `platformJsonStr` | RSA | 平台登录附加 JSON |

### 3.2 密码摘要（`EncryptUtils.encryptPassword`）

```
password = lower( hex( MD5( 明文密码 + "boeyu.com" ) ) )
```

固定盐 `boeyu.com`，小写十六进制，**不是** RSA。

### 3.3 AES（口令校验）

`AESUtils.encrypt(str)` 用于「退出管控口令」这类短口令：

- 算法：`AES/ECB/PKCS5Padding`（Java 里 `Cipher.getInstance("AES")` 的默认值）
- 密钥：`A837FA19D40CF599C11C438829256466`（16 字节，十六进制字符串直接转 byte）
- 输出：Base64（无换行）

### 3.4 一个可用的构造示例

```js
import crypto from 'node:crypto';

const PUB_HEX = '30819F30...0203010001'; // 完整公钥见 3.1，这里省略中段

function rsaEncrypt(text) {
  const key = crypto.createPublicKey({ key: Buffer.from(PUB_HEX, 'hex'), format: 'der', type: 'spki' });
  const buf = Buffer.from(text, 'utf8');
  const CHUNK = 117;
  const blocks = [];
  for (let i = 0; i < buf.length; i += CHUNK) {
    blocks.push(crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, buf.subarray(i, i + CHUNK)));
  }
  const head = Buffer.alloc(4);
  head.writeInt32BE(buf.length <= CHUNK ? 1 : blocks.length);
  return Buffer.concat([head, ...blocks.flatMap((b) => {
    const len = Buffer.alloc(4);
    len.writeInt32BE(b.length);
    return [len, b];
  })]).toString('base64');
}
```

---

## 4. 接口详解

### 4.1 设备密钥登录

```
POST /user/userLoginByDeviceKey
Content-Type: application/x-www-form-urlencoded
```

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `deviceKey` | string | 是 | 设备唯一号，**RSA 加密后 Base64** |
| `jsonDevice` | string | 是 | 设备信息 JSON（5.4），RSA 加密 |
| `extraInfo` | string | 是 | `LoginExtra` JSON（5.4），RSA 加密 |

响应 `data`：`UserInfo`（5.1），关键字段 `userId`、`userName`、`name`、`userToken`、`controlState`、`privateString`。

客户端判定（`LoginActivity.loginSuccess`）：`status==200` 且 `data.userId`、`data.userToken` 均非空才算成功，否则提示「数据错误」。成功后写 `UserPrefs`，进入 `getUserStatus` 轮询。

> 这是**设备已绑定用户**时的免密登录：设备号本身就是凭据。设备未绑定时返回非 200（同一套状态码里 `101` 表示「该设备没有绑定用户」），客户端转而显示「查询绑定用户」入口。

### 4.2 账号密码登录

```
POST /user/userLoginByBoeyuUserName
Content-Type: application/x-www-form-urlencoded
```

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `userName` | string | 是 | 账号，RSA 加密 |
| `password` | string | 是 | `md5(明文 + "boeyu.com")`，见 3.2 |
| `scanLogin` | int | 是 | 固定 `1` |
| `isAutoLogin` | int | 是 | 手动登录 `0`，自动登录 `1` |
| `jsonDevice` | string | 是 | 设备信息，RSA 加密 |
| `extraInfo` | string | 是 | `LoginExtra`，RSA 加密 |

响应同上。客户端还会用 `LoginActivity.loginSuccess(name, resp, 1)` 把账号写回 `data.userName`。

### 4.3 分组扫码登录

```
POST /user/groupQrCodeLogin
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `groupId` | string | 分组 ID（明文） |
| `code` | string | 扫码得到的码（明文） |
| `scanLogin` | int | `1` |
| `isAutoLogin` | int | `0` |
| `jsonDevice` | string | RSA |
| `extraInfo` | string | RSA |

### 4.4 按设备号查询绑定用户

```
POST /user/queryUserByDeviceKey
Content-Type: application/x-www-form-urlencoded
（无 Authorization）
```

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `deviceKey` | string | 是 | 设备唯一号，RSA 加密 |

响应 `data`：`UserInfo`（服务端只回必要字段）。客户端把它渲染成「设备已绑定：`abc***xyz`（张*）」——即 `userName` 前 3 位 + `*` + 后 4 位，姓名只留首字（`UserPrefs.getUserNameMask` / `TxtUtils.getNameMask`）。

`status != 200` 时把 `msg` 直接显示在绑定提示区，**不弹窗**。这条接口是登录页判断「这台设备归谁」的唯一依据，也是网关侧「设备号 → 用户名」最便宜的关联点。

### 4.5 登录态探测 `getUserStatus` ★

```
POST /user/user/getUserStatus
Authorization: <userToken>
Content-Length: 0
```

**没有请求参数**（OkGo 只设了 header）。响应 `data`：`UserInfo`（完整）。

客户端处理（`WebService.queryUserState`）：

```
parseBodyEx(...) 失败（不是合法信封） → 视为网络/服务异常，稍后重试
status == 101 && msg != null        → logoffUser(msg)：清 token、清策略、重启 launcher
status != 200（其它）               → 只 Toast msg，保持登录态
status == 200 且 data.userId 非空   → 刷新 UserInfo、策略、锁屏参数，标记在线
status == 200 但 data.userId 为空   → 打日志「用户数据无效」，不改状态
```

因此这个接口同时承担三件事：

1. **心跳**（60s 一次）；
2. **身份/策略刷新**（`data` 里带完整 `UserInfo`，包括 `privateString` 策略串）；
3. **踢下线**（服务端回 `101` 即强制登出）。

对本仓库的含义：`statusEndpoint: user/user/getUserStatus` 配在 `protocol.yaml` 里，网关解析到 `101` 就把该 `Authorization` 对应的会话置为「已失效」，令牌置空——见第 7 节。

### 4.6 策略拉取 `getUserStrategy`

```
POST /user/user/getUserStrategy
Authorization: <userToken>
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `randomNum` | long | 上次拿到的版本号；`0` = 强制全量（策略缓存关闭或强制刷新时） |

响应 `data`：`ServerSafePolicy`（5.3）。特殊状态码 **`606` = 策略未变化**，此时 `data` 可能为空，客户端沿用本地缓存。

策略正文藏在 `data.strategySoftwareRule.preferenceCustom` —— 一个 **JSON 字符串**（不是对象）。客户端解析前会做兼容处理：不以 `{` 开头就补上花括号，并把中文引号 `“”` 换成 `"`。所以改写响应时可以直接给对象，也可以给「`a:1,b:2`」这种片段串。

### 4.7 管控模式上报 `updateControlState`

```
POST /user/updateControlState
（无 Authorization）
```

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `deviceId` | string | 设备 ID（明文） |
| `state` | int | `1` = 开启管控，`2` = 关闭管控 |

响应 `data` 通常为 `null`；客户端只看 `status`，成功后把「已上报」标记写进本地（`manage_state_updated`），失败下次重试。

### 4.8 退出管控 / 退出登录口令校验

```
GET /user/user/userLogoutControl?userId=<userId>&password=<AES 密文>
GET /user/user/userLogoutLogin?userId=<userId>&password=<AES 密文>
```

- 前者校验「退出管控」口令，后者校验「退出登录」口令。
- `password` 用 **AES**（3.3），不是 RSA。
- 响应 `status==200` 即通过；否则 `msg` 提示（如「口令错误」）。

### 4.9 远程锁屏

```
POST /user/user/lockScreen
Authorization: <userToken>
```

无参数，服务端下发锁屏指令。响应 `data` 含锁屏参数（`lockKey` / `lockPassword` / `lockState`，随 `UserInfo` 一起下发）。

### 4.10 日志上报（`logs.boeyu.com`）

日志走独立域 `https://logs.boeyu.com/boeyuLog/`，**不带 Authorization**，靠 `deviceId` + `userId` 归属。

| 接口 | 参数 | 说明 |
| --- | --- | --- |
| `POST deviceActionLog/insertDeviceActionLog` | `deviceId`、`jsonStr` | 设备操作日志（开关机、安装、退出管控等） |
| `POST appStartLog/insertAppStartLogNew` | `deviceId`、`userId`、`jsonStr` | 应用启动记录 |
| `POST appUseTimeLog/insertAppUseTimeLog` | `deviceId`、`userId`、`jsonStr` | 应用使用时长 |
| `POST appActionLog/insertAppActionLog` | `deviceId`、`userId`、`jsonStr` | 应用操作（安装/卸载） |
| `POST wifiConnectLog/insertWifiConnectLog` | `deviceId`、`jsonStr` | WiFi 连接记录 |
| `POST deviceLocationLog/insertDeviceLocationLog` | `deviceId`、`jsonStr` | 定位轨迹 |
| `POST locationExceptionLog/insertLocationExceptionLog` | `deviceId`、`jsonStr` | 区域告警（电子围栏） |

`jsonStr` 是**未加密**的 JSON 串（数组或对象），这也是网关做「日志置空」改写最省事的点：把 `jsonStr` 置成 `[]` 即可。

---

## 5. 数据结构

### 5.1 `UserInfo`

登录、`getUserStatus`、`queryUserByDeviceKey` 共用。字段名即 JSON key（Java 侧是 public 字段 / 直接映射的 getter）。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `userId` | string | 用户 ID（判定「是否有效用户」就看它） |
| `userName` | string | 账号 |
| `name` | string | 真实姓名 |
| `userToken` | string | **登录令牌**，后续所有请求的 `Authorization` |
| `controlState` | int | 管控模式：`1` 学习/放行，`2` 管控（客户端 `switchUserMode` 依据） |
| `userState` | int | 用户状态（登录成功时客户端本地置 1） |
| `loginType` | int | 登录方式（1 账号 / 2 扫码 / 4 设备 …，客户端本地赋值） |
| `organId` / `organName` / `organType` | string/int | 机构 |
| `groupName` / `groupId` | string | 分组 |
| `className` / `classId` | string | 班级 |
| `periodName` | string | 学段 |
| `gradeAliasName` | string | 年级别名 |
| `joinYear` | string | 入学年份 |
| `sex` | int | 性别 |
| `parentId` / `parentPhone` | string | 家长绑定信息 |
| `lockKey` | string | 锁屏标识（`getLockScreenId`） |
| `lockPassword` | string | 锁屏口令 |
| `lockState` | int | `0` 未锁，非 0 锁定 |
| `superPassword` | string | 超级密码 |
| `power` | boolean | 设备权限（`selectDevicePower` 的结果） |
| `privateString` | string | **策略原始串**（`getRawPolicies`），格式见 5.2 |
| `dictionaryOtherPlatform` | object | 平台信息（`PlatformInfo`） |
| `otherUserInfoResult` | object | `{ username, organName, groupname, className }` |
| `pushUser` / `pushSource` | string/int | 推送来源 |
| `userLocationState` | int | 定位状态 |
| `adminName` | string | 管理员名 |
| `otherUserName` | string | 第三方账号名 |

> `privateString` 这个名字很反直觉：它就是策略 JSON。客户端 `UserPolicy.parse(privateString)` 后写入 `UserPrefs`，随后 `SafeController.updateUserPolicies()` 应用。

### 5.2 `UserPolicy`（策略）

`UserPolicy extends PreferenceSettings`，比基类只多三个**字符串**字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `switch_on` | string | 强制开启的功能码串（客户端按字符串包含匹配，约定逗号分隔，如 `"1004,1005"`） |
| `switch_off` | string | 强制关闭的功能码串 |
| `ui_off` | string | 隐藏的 UI 入口标识串；`isClosedUI(x)` = `ui_off.contains(x)` |

功能码是客户端内部枚举（如 `1004` 蓝牙；设备接口白名单范围 `1000`–`1071`），具体含义随版本变化，**不要在前端硬编码中文名**——本仓库的「用户策略」编辑器因此只做 JSON 编辑，不锁字段。

基类 `PreferenceSettings` 有 **160 余个字段**，全部是策略开关（含 `enableInstaller` 这类正向开关）。常用的几组：

**总开关 / 模式**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `enabled` | boolean | 策略总开关 |
| `accountLogin` | boolean | 是否允许账号登录 |
| `appLock` | boolean | 应用锁 |
| `backRunning` / `backService` | boolean | 允许后台运行 / 后台服务 |
| `forceDefaultLauncher` | boolean | 强制默认桌面 |
| `rawLauncher` / `fullRawLauncher` | boolean | 原生桌面 / 全原生桌面 |
| `singleApp` | string | 单应用模式（包名） |
| `appMeasureManagementUI` | boolean | 应用管控界面 |

**禁用类（`disable*`，boolean，true=禁用）**

`disableWifi`、`disableMobileData`、`disableWifiAp`、`disableWifiSettings`、`disableSimCard`、`disableCameraUI`、`disableCaptureScreen`、`disableClipboard`、`disableAppStore`、`disableSettingsSearch`、`disableSystemLauncherUI`、`disableFileBrowser`、`disableFeedback`、`disableOtaUpgrade`、`disableUpdatePolicy`、`disableModifyAccounts`、`disableDrawOverlays`、`disableScreenOff`、`disableScreenGuard`、`disableAntiVirus`、`disableAppContextMenu`、`disableBindApplet`、`disableMediaControl`、`disableMagazineScreen`、`disableWiredProjection`、`disableStopMsgClient`、`disableAboutApp`、`disableAboutDevice`、`disableNoInternetDialog`、`disableChainStartApps`(string)…

**名单类（逗号分隔的包名/ID 串）**

| 字段 | 说明 |
| --- | --- |
| `hideApps` / `unhideApps` | 隐藏 / 取消隐藏应用 |
| `suspendApps` / `unsuspendApps` | 冻结 / 解冻应用 |
| `disallowRunningApps` | 禁止运行 |
| `controlDisabledApps` | 受控但禁用的应用 |
| `installBlockApps` / `autoInstallApps` / `autoUninstallApps` / `disabledUninstallApps` | 安装/卸载白黑名单 |
| `forceEnableApps` / `forceEnable` | 强制启用 |
| `cameraBlackApps` / `cameraWhiteApps` | 相机黑白名单 |
| `hiddenLauncherIcons` / `hideQuickSwitches` / `hideSystemSettingsItem` / `retainSystemSettingsItem` / `settingsItem` | 桌面与设置项可见性 |
| `whiteWifiMacList` / `deviceTrustWifiAp` / `unavailableSsids` / `trustIccid` / `trustImsi` / `trustUsbDevices` | 网络与外设信任 |
| `defaultBrowser` / `defaultInputtingMethod` / `defaultVideoPlayer` / `defaultDesktopPackageName` / `defaultOpenSoftwarePackageName` | 默认应用 |

**复杂对象**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `allowPerms` / `denyPerms` / `lockPerms` | `PermPolicy[]` | 权限允许 / 拒绝 / 锁定 |
| `appOpsRules` | `AppOpsPolicy[]` | AppOps 规则 |
| `activityStartPolicy` / `taskStartPolicy` | object | 启动策略 |
| `fileClearPolicy` / `storagePolicy` / `storageLockPolicy` | object | 存储与清理 |
| `screenGuardPolicy` / `statusBarPolicy` / `watemarkOption` | object | 护眼 / 状态栏 / 水印 |
| `superCode` | object | 超级密码配置 |
| `regionConfig` | object | 区域策略 |
| `prefsArgs` | `PrefsArgs[]` | 原生 Settings 键值注入 |
| `invokes` | `ZwCall[]` | 反射调用（**高危**，可直接调系统 API） |

> 全量字段清单可直接看反编译产物 `manage/control/PreferenceSettings.java`（160 余个 public 字段）。本仓库只保证「原样存取」，不做语义校验——厂商随时会加新键，强校验会让新策略写不进来。

### 5.3 `ServerSafePolicy`（`getUserStrategy` 的 `data`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `randomNum` | long | 策略版本号，回传给下一次请求 |
| `strategy` | object | 策略元信息：`strategyId`、`strategyName`、`strategyType`、`otherUrl`（应用市场地址）、`machineBindFlag`、`parentBindState`、`deviceShutdown` |
| `strategySoftwareRule` | object | **`preferenceCustom`**：策略 JSON 字符串（5.2） |
| `strategySoftware` | `BindApp[]` | 允许安装/使用的应用清单（含下载地址、签名、版本） |
| `strategySoftwareWhiteList` | `NetworkWhite[]` | 网络白名单 |
| `strategyBrowserWhiteList` | `BrowserWhite[]` | 浏览器白名单 |
| `strategyComponents` | `StrategyComponents[]` | 组件白名单（`deviceInterfaceFlagList`） |
| `strategyDeviceInterface` | object | 设备接口策略 |
| `desktopTheme` | object | 桌面主题 |
| `orderTask` / `repeatTimeTask` | object | 定时任务（一次性 / 重复） |
| `softwareTime` | object | 应用可用时段 |
| `stockade` | object | 电子围栏 |

### 5.4 `jsonDevice` 与 `extraInfo`

`jsonDevice`（`CommonRequest.makeDeviceInfo`）：

```json
{
  "device_key": "…", "wifi_mac": "…", "manufacturer": "HONOR", "brand": "HONOR",
  "model": "…", "version": "…", "serial": "…", "imei": "…", "imei2": "…",
  "system": "Android 12", "android_id": "…", "screen": "1200x2000",
  "battery": 87, "deviceName": "…", "totalSpace": 123456, "usableSpace": 65432
}
```

注意内层键是 `device_key`（下划线），**外层表单参数是 `deviceKey`（驼峰）**，两个不一样。

`extraInfo`（`LoginExtra.make`）：

```json
{
  "launcherPackage": "com.boeyu.honor.launcher",
  "versionCode": 512,
  "networkType": 1,
  "networkId": "…", "networkName": "…",
  "location": "lat,lng", "address": "…"
}
```

`networkType`：`1` WiFi（`networkId`=BSSID）、`2` 移动网络（`networkId`=基站）、其它为无网。

---

## 6. 客户端状态机

```
启动
 ├─ UserPrefs 有 userId + userToken ?
 │    ├─ 否 → 登录页：queryUserByDeviceKey（显示「已绑定 xxx」）
 │    │         ├─ 点「设备登录」 → userLoginByDeviceKey
 │    │         └─ 账号密码        → userLoginByBoeyuUserName
 │    └─ 是 → getUserStatus
 │              ├─ 200 + data.userId → 在线，拉策略 getUserStrategy → 应用策略
 │              ├─ 101               → logoffUser(msg)：清 token / 清策略 / 重启 launcher
 │              └─ 其它              → Toast，保持登录态，60s 后重试
 └─ 在线期间：每 60s getUserStatus；策略变更走 606 增量
```

**判定「在线」的两个条件**（缺一不可）：`status == 200` 且 `data.userId` 非空。
**判定「失效」的唯一条件**：`status == 101`（且 `msg` 非空）。

服务端只要想踢人，回 `101` 就够；想让人「保持登录但被限制」，回 `200` 并改 `data.controlState` / `data.privateString`。

---

## 7. 与本中间层的对应关系

### 7.1 会话建档

`protocol.yaml → sessionEndpoints` 列出的四个接口，响应里带完整身份，是会话表的**建档来源**：

```yaml
sessionEndpoints:
  - user/userLoginByDeviceKey
  - user/userLoginByBoeyuUserName
  - user/groupQrCodeLogin
  - user/user/getUserStatus
```

`getUserStatus` 虽然不登录，但它带 `userId`/`userName`/`name`/`privateString`，用户长期在线时只靠登录报文会漏人，所以同样纳入。

### 7.2 按 `Authorization` 追踪

关闭「请求头脱敏」（`maskSensitiveHeaders=false`，默认）后，`authorization` 原文入库，于是：

- 登录响应里的 `userToken` 落到 `Session.authToken`（同时存 `tokenHash`）；
- 之后**任何**带同一 `Authorization` 的请求（策略拉取、日志上报、锁屏轮询）都会 `touchByAuthToken`，把 `lastSeenAt` 续上；
- 控制台就能看到「这个令牌现在归谁、最后活跃在什么时候」。

打开头脱敏时仍保留 `tokenHash`（只存哈希、不存原文），追踪能力不变，只是库里看不到明文令牌。

### 7.3 `101` 时置空令牌

```yaml
statusEndpoint: user/user/getUserStatus
```

网关解析 `getUserStatus` 的响应体，命中 `status === 101` 就把该 `Authorization` 对应的会话 `authToken` / `tokenHash` / 展示 token 一并清空并置为下线（`clearAuthToken`）。这与客户端 `logoffUser` 是同一时刻的两种视角：客户端清本地，服务端清会话。

反向情况也处理了：`status === 200` 且 `data.userToken` 与请求头里的令牌不同（服务端换发了新令牌），网关会把新令牌绑到该用户名下。

### 7.4 改写规则时的注意事项

| 场景 | 写法 |
| --- | --- |
| 让设备「未绑定」 | `getUserStatus` 返回 `{"status":101,"msg":"该设备没有绑定用户","data":null}` |
| 让设备「保持在线但改策略」 | 返回 `200`，改 `data.privateString` 为 `{"switch_off":"1004"}` 这类串 |
| 策略不改 | `getUserStrategy` 返回 `{"status":606,"msg":"未变化","data":null}` |
| 屏蔽日志 | 日志接口把 `jsonStr` 改成 `[]`（`rewrite` + `body` 置空） |
| 匹配请求体 | 记住是**表单串**（`deviceKey=...&jsonDevice=...`），不是 JSON |

---

## 附录 A 全量路径表

`UrlConstants` 里所有业务路径（相对 `https://s.boeyu.com/`）。「鉴权」列的 ✓ 表示代码里明确加了 `Authorization` 头。

| 常量 | 路径 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- | --- |
| `LOGIN_BY_DEVICE_ID` | `user/userLoginByDeviceKey` | POST | | 设备密钥登录 |
| `LOGIN_BY_USER_NAME` | `user/userLoginByBoeyuUserName` | POST | | 账号密码登录 |
| `LOGIN_BY_GROUP_ID` | `user/groupQrCodeLogin` | POST | | 分组扫码登录 |
| `LOGIN_BY_PLATFORM` | `user/userLoginByOtherUserName` | POST | | 平台码登录 |
| `LOGIN_BY_THIRD` | `user/userLoginOtherUserName` | POST | | 第三方账号登录 |
| `LOGIN_BY_FULIMAKE` | `user/userLoginByFlm` | POST | | 富力麦平台登录 |
| `REGISTER_PHONE_USER` | `user/registerUser` | POST | | 手机号注册 |
| `QUERY_BIND_BY_DEVICE_ID` | `user/queryUserByDeviceKey` | POST | | 按设备号查绑定用户 |
| `QUERY_USER_STATE` | `user/user/getUserStatus` | POST | ✓ | 登录态探测 / 心跳 |
| `QUERY_SAFE_POLICY` | `user/user/getUserStrategy` | POST | ✓ | 策略拉取（606=未变） |
| `QUERY_INIT_POLICY` | `platformUser/getUserStrategyNoToken` | POST | | 免 token 初始策略 |
| `CHANGE_MANAGE_STATE` | `user/updateControlState` | POST | | 上报管控模式（`deviceId`+`state`） |
| `UPDATE_CONTROL_STATE` | `user/user/updateUserControlState` | POST | ✓ | 上报用户管控状态 |
| `CHECK_ADMIN_PASSWORD` | `user/user/userLogoutControl` | GET | | 退出管控口令校验（AES） |
| `CHECK_LOGOFF_PASSWORD` | `user/user/userLogoutLogin` | GET | | 退出登录口令校验（AES） |
| `CHECK_GLOBAL_PASSWORD` | `admin/isControlPassword` | GET | | 全局管控口令校验 |
| `CHECK_THIRD_PASSWORD` | `passwordType/verificationPassword` | POST | | 第三方密码校验 |
| `CHECK_DEVICE_AUTHORITY` | `user/user/selectDevicePower` | POST | | 设备权限查询 |
| `CHECK_ENCRYPT_INFO` | `user/user/verificationInfo` | POST | | 加密信息校验 |
| `CHECK_THIRD_BIND_STATE` | `user/user/uploadThirdUserInfo` | POST | | 第三方绑定状态 |
| `LOCK_SCREEN` | `user/user/lockScreen` | POST | ✓ | 远程锁屏 |
| `UPDATE_USER_INFO` | `user/user/updateUserInfo` | POST | ✓ | 更新用户信息 |
| `QUERY_CONTACTS` | `user/user/getUserInfos` | POST | ✓ | 用户信息列表 |
| `QUERY_DEVICE_STATE` | `user/user/selectDeviceState` | POST | | 设备状态 |
| `QUERY_CUSTOM_DEVICE_INFO` | `user/user/selectCustomizeDeviceInfoById` | POST | | 自定义设备信息 |
| `GET_DEVICE_EXTERNAL_INFO` | `user/user/getDeviceExternalInfo` | POST | | 外设信息 |
| `UPLOAD_DEVICE_EXTERNAL` | `user/user/uploadDeviceExternal` | POST | | 外设上报 |
| `UPLOAD_DEVICE_INFO` | `user/uploadDeviceInfo` | POST | | 设备信息上报 |
| `UPLOAD_DEVICE_LOCATION` | `user/setLocationInfo` | POST | | 位置上报 |
| `UPLOAD_REALTIME_LOCATION` | `user/setLocationInfoByUser` | POST | ✓ | 实时位置上报 |
| `UPDATE_DEVICE_BATTERY` | `user/user/updateDeviceBatteryEx` | POST | ✓ | 电量上报 |
| `QUERY_SYSTEM_TIME` | `user/user/getSystemTime` | GET | | 服务器时间（校时） |
| `QUERY_VERSION` | `common/getSoftware` | POST | | 版本 / 升级包 |
| `QUERY_CERT_PINS` | `common/getCertificateSignature` | GET | | 证书签名（pinning 用） |
| `QUERY_SUPER_CODE_SEED` | `common/getDeviceSecretKey` | POST | | 超级密码种子 |
| `QUERY_DEVICE_TASK` | `common/getUserOffLineCode` | POST | | 离线码 |
| `RESET_DEVICE_TASK` | `common/resetUserOffLineCode` | POST | | 重置离线码 |
| `QUERY_DEVICE_POLICY` | `common/selectUseTimeByDevice` | POST | | 设备可用时段 |
| `QUERY_GROUP_LIST` | `common/queryGroupInfoByOrganId` | POST | | 分组列表 |
| `QUERY_ORGAN_LIST` | `common/queryByPeriod` | POST | | 机构 / 学段列表 |
| `QUERY_DO_ACCOUNT` | `common/selectDOAccountList` | POST | | DO 账号列表 |
| `UPDATE_CONTROL_APPS` | `common/addDeviceSoftwareList` | POST | | 添加设备应用 |
| `UPDATE_DEVICE_APPS` | `deviceSoftwareList/addDeviceSoftwareList` | POST | | 设备应用清单 |
| `QUERY_BIND_APPS` | `user/user/selectSoftwareListByUser` | POST | ✓ | 用户可用应用 |
| `QUERY_BIND_APPLET_QRCODE` | `user/user/getParentBindInfo` | POST | ✓ | 家长绑定信息 |
| `QUERY_BIND_APPLET_QRCODE_EX` | `user/user/getMiniCode` | POST | ✓ | 小程序码 |
| `QUERY_PREVENT_EYE_PARAMS` | `userProtectEye/selectByUserId` | POST | ✓ | 护眼参数 |
| `QUERY_PLATFORM_BY_DEVICE` | `user/serialVerification` | POST | | 序列号验证 |
| `QUERY_PLATFORM_INFO` | `platformUser/selectByPlatformCode` | POST | | 平台码信息 |
| `SEND_MSG` | `user/user/send` | POST | ✓ | 消息发送 |
| `UPLOAD_FILE_LIST` | `user/user/sendUserPadFiles` | POST | ✓ | 文件列表上报 |
| `UPLOAD_LOCAL_FILE` | `user/user/sendSuccessFileUrl` | POST | ✓ | 文件地址上报 |
| `LOCAL_UPLOAD_FILE` | `user/user/AndroidUploadFiles` | POST | | 文件上传（本地部署） |
| `COMMIT_FEEDBACK` | `userFeedback/insertUserFeedback` | POST | | 意见反馈 |
| `NOTIFY_REGION_WARNING` | `locationExceptionLog/insertLocationExceptionLog` | POST | | 区域告警 |
| `UPLOAD_POWER_CYCLE` | `anomaly_device/insert_anomaly_log` | POST | | 异常重启日志 |
| `STS_SERVER_URL` | `user/user/getOssUploadKey` | POST | | OSS 上传凭证 |

日志域（相对 `https://logs.boeyu.com/boeyuLog/`）：

| 路径 | 参数 | 说明 |
| --- | --- | --- |
| `deviceActionLog/insertDeviceActionLog` | `deviceId`、`jsonStr` | 设备操作日志 |
| `appStartLog/insertAppStartLog` | `deviceId`、`userId`、`jsonStr` | 应用启动（旧） |
| `appStartLog/insertAppStartLogNew` | `deviceId`、`userId`、`jsonStr` | 应用启动（新） |
| `appUseTimeLog/insertAppUseTimeLog` | `deviceId`、`userId`、`jsonStr` | 应用使用时长 |
| `appActionLog/insertAppActionLog` | `deviceId`、`userId`、`jsonStr` | 应用操作 |
| `wifiConnectLog/insertWifiConnectLog` | `deviceId`、`jsonStr` | WiFi 连接 |
| `deviceLocationLog/insertDeviceLocationLog` | `deviceId`、`jsonStr` | 定位轨迹 |

## 附录 B 联调清单

用假上游跑通这套协议，最少要实现：

1. `POST /user/queryUserByDeviceKey` → `{"status":200,"msg":"ok","data":{"userId":"u1","userName":"zhangsan","name":"张三"}}`
2. `POST /user/userLoginByDeviceKey` → 同上 + `"userToken":"tok-1"`、`"controlState":2`
3. `POST /user/user/getUserStatus` → 在线 `200`（带 `userId`/`privateString`）；踢人 `101`
4. `POST /user/user/getUserStrategy` → `{"status":200,"data":{"randomNum":1,"strategySoftwareRule":{"preferenceCustom":"{\"switch_off\":\"1004\"}"}}}`
5. 日志域返回 `{"status":200,"msg":"ok","data":null}` 即可

`privateString` 与 `preferenceCustom` 都接受「不带花括号」的片段串（客户端会补），但**推荐给合法 JSON**，可读性更好。
