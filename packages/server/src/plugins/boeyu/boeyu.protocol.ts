/**
 * boeyu 协议语义（v0.11.1 插件化）。
 *
 * 来源：客户端 APK `com.boeyu.launcher.net.WebService.queryUserState`（2026-12 反编译）：
 *
 *   POST {BASE}user/user/getUserStatus
 *   Header: Authorization: <UserPrefs.getToken()>
 *
 *   onSuccess:
 *     status == 200 且 data.userId 非空 → 有效用户，刷新本地 UserInfo / policies
 *     status == 101（msg 非空）        → logoffUser(msg)：清 token、重启 launcher
 *     其它 status                       → 只提示错误，不退出登录
 *
 * 所以「登录失效」的判据是 **status === 101**，不是 401、也不是 HTTP 状态码。
 */

/** 业务成功 */
export const BOEYU_STATUS_OK = 200;
/** 客户端判定"登录失效"（会执行 logoffAccount 清本地 token） */
export const BOEYU_STATUS_LOGIN_EXPIRED = 101;

/** 是否登录失效：与客户端 logoffUser 的触发条件保持一致 */
export function isLoginExpired(status: unknown): boolean {
  return Number(status) === BOEYU_STATUS_LOGIN_EXPIRED;
}

/** 是否成功 */
export function isOk(status: unknown): boolean {
  return Number(status) === BOEYU_STATUS_OK;
}

/** 登录态探测接口（与 protocol.yaml 的 statusEndpoint 同源） */
export const BOEYU_STATUS_ENDPOINT = 'user/user/getUserStatus';

/** 插件元信息：控制台「插件」页展示用 */
export const BOEYU_PLUGIN_META = {
  id: 'identity.boeyu',
  name: 'boeyu 协议解析',
  version: '1.2.0',
  description: '解析登录 / getUserStatus / 策略下发响应，建立用户与设备、Authorization 令牌的映射',
} as const;
