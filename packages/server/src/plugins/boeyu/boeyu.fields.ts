/**
 * boeyu 客户端协议字段表（v0.11.1 插件化）。
 *
 * 这些字段名全部来自客户端 APK（com.boeyu.honor.launcher）的逆向结论，
 * 属于「客户端专属知识」，不允许散落在代理内核里：
 *   - 改厂商/改版本时只改本文件；
 *   - 核心只依赖这里的常量，不认识具体字段名。
 */

/** 设备号字段白名单（字段名小写化并去掉 -/_ 后比对） */
export const BOEYU_DEVICE_FIELD_KEYS: readonly string[] = [
  'deviceid',
  'boeyudeviceid',
  'boeyusharedeviceid',
  'sharedeviceid',
  // DEVICE_KEY 保留为线索：16 位 hex 视作 did，RSA 密文归一化时会被丢弃
  'devicekey',
];

/** 登录 / 状态响应里的用户名候选（按优先级） */
export const BOEYU_USER_NAME_FIELDS: readonly string[] = [
  'userName',
  'username',
  'nickName',
  'nickname',
  'realName',
  'account',
  'phone',
  'mobile',
  'userAccount',
];

/** 真实姓名候选（展示名合并用） */
export const BOEYU_REAL_NAME_FIELDS: readonly string[] = ['name', 'realName'];

/** 用户 ID 候选（uid 是主键；userId / user_id / uid / accountKey / id 都出现过） */
export const BOEYU_USER_ID_FIELDS: readonly string[] = [
  'userId',
  'user_id',
  'uid',
  'accountKey',
  'id',
];

/** 设备 key 候选（登录响应 data 里） */
export const BOEYU_DEVICE_KEY_FIELDS: readonly string[] = ['device_key', 'deviceKey', 'deviceId'];

/** 明文设备号候选（boeyu_device_id 系列） */
export const BOEYU_PLAIN_DEVICE_FIELDS: readonly string[] = [
  'boeyu_device_id',
  'boeyu_share_device_id',
  'device_id',
  'DEVICE_KEY',
];

/** token 候选（登录响应 data 里） */
export const BOEYU_TOKEN_FIELDS: readonly string[] = ['token', 'access_token', 'sessionId'];

/** 16 位十六进制 = boeyu_device_id（大小写不敏感） */
export const BOEYU_SHORT_DEVICE_ID_RE = /^[0-9a-f]{16}$/i;
/** 32 位十六进制 = 真实 uid，禁止归入 deviceId */
export const BOEYU_LONG_UID_RE = /^[0-9a-f]{32}$/i;
/** FZ 开头账号（FZ4779118240） */
export const BOEYU_FZ_ACCOUNT_RE = /^FZ\d+$/i;
