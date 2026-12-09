/**
 * 全能编辑器：可编辑的客户端接口预设（来自 docs/client-protocol.md 附录 A）。
 *
 * 每个预设给出：
 *   - path / method：生成 mock 规则时的匹配地址；
 *   - defaultResponse：一键载入的响应信封骨架（status/msg/data），
 *     字段取自协议文档的真实结构，运维改完即可一键生成规则。
 *
 * 这里刻意只放"响应会被客户端消费、值得 mock"的接口；
 * 纯上报类（日志/电量/位置）返回固定的 status=200 即可，无需字段骨架。
 */

export interface ApiPreset {
  key: string;
  /** 相对 s.boeyu.com 的路径（不带前导斜杠，与流量库一致） */
  path: string;
  method: 'GET' | 'POST';
  label: string;
  group: '登录与身份' | '策略' | '设备状态' | '口令与安全' | '应用与时段' | '其它';
  /** 响应信封骨架；null 表示用通用 {status:200,msg:null,data:null} */
  defaultResponse: unknown;
}

const envelope = (data: unknown): Record<string, unknown> => ({ status: 200, msg: null, data });

export const API_PRESETS: ApiPreset[] = [
  // ---------- 登录与身份 ----------
  {
    key: 'getUserStatus',
    path: 'user/user/getUserStatus',
    method: 'POST',
    label: '登录态探测 / 心跳',
    group: '登录与身份',
    defaultResponse: envelope({
      userId: '5209988076af4a34b4aadc76912a5367',
      userName: 'FZ4779118240',
      adminId: '7b8c40f3c8c849e3a55628d233d4980',
      adminName: '18039508511',
      name: '王玉玲',
      phone: '',
      sex: 0,
      userState: 2,
    }),
  },
  {
    key: 'queryUserByDeviceKey',
    path: 'user/queryUserByDeviceKey',
    method: 'POST',
    label: '按设备号查绑定用户',
    group: '登录与身份',
    defaultResponse: envelope({
      uid: '5209988076af4a34b4aadc76912a5367',
      userName: 'FZ4779118240',
      name: '王玉玲',
      organName: '福建省福州第三中学',
      token: '',
    }),
  },
  {
    key: 'loginByDeviceKey',
    path: 'user/userLoginByDeviceKey',
    method: 'POST',
    label: '设备密钥登录',
    group: '登录与身份',
    defaultResponse: envelope({
      userId: '5209988076af4a34b4aadc76912a5367',
      userName: 'FZ4779118240',
      name: '王玉玲',
      userToken: 'replace-with-token',
      deviceKey: 'a1b2c3d4e5f60718',
    }),
  },
  {
    key: 'loginByUserName',
    path: 'user/userLoginByBoeyuUserName',
    method: 'POST',
    label: '账号密码登录',
    group: '登录与身份',
    defaultResponse: envelope({
      userId: '5209988076af4a34b4aadc76912a5367',
      userName: 'FZ4779118240',
      name: '王玉玲',
      userToken: 'replace-with-token',
    }),
  },
  {
    key: 'logoutLogin',
    path: 'user/user/userLogoutLogin',
    method: 'GET',
    label: '退出登录口令校验',
    group: '登录与身份',
    defaultResponse: envelope(true),
  },
  {
    key: 'logoutControl',
    path: 'user/user/userLogoutControl',
    method: 'GET',
    label: '退出管控口令校验',
    group: '登录与身份',
    defaultResponse: envelope(true),
  },

  // ---------- 策略 ----------
  {
    key: 'getUserStrategy',
    path: 'user/user/getUserStrategy',
    method: 'POST',
    label: '策略拉取（安全策略）',
    group: '策略',
    defaultResponse: envelope({
      strategy: { strategyId: '', strategyName: '', strategyType: 0, randomNum: 0 },
    }),
  },
  {
    key: 'getUserStrategyNoToken',
    path: 'platformUser/getUserStrategyNoToken',
    method: 'POST',
    label: '免 token 初始策略',
    group: '策略',
    defaultResponse: envelope({
      strategy: { strategyId: '', strategyName: '', strategyType: 0, randomNum: 0 },
    }),
  },

  // ---------- 设备状态 ----------
  {
    key: 'selectDeviceState',
    path: 'user/user/selectDeviceState',
    method: 'POST',
    label: '设备状态',
    group: '设备状态',
    defaultResponse: envelope({ deviceState: 1, online: true }),
  },
  {
    key: 'selectDevicePower',
    path: 'user/user/selectDevicePower',
    method: 'POST',
    label: '设备权限查询',
    group: '设备状态',
    defaultResponse: envelope({ power: 1 }),
  },
  {
    key: 'uploadDeviceInfo',
    path: 'user/uploadDeviceInfo',
    method: 'POST',
    label: '设备信息上报',
    group: '设备状态',
    defaultResponse: envelope(null),
  },
  {
    key: 'getSystemTime',
    path: 'user/user/getSystemTime',
    method: 'GET',
    label: '服务器时间（校时）',
    group: '设备状态',
    defaultResponse: envelope({ time: 0 }),
  },

  // ---------- 口令与安全 ----------
  {
    key: 'lockScreen',
    path: 'user/user/lockScreen',
    method: 'POST',
    label: '远程锁屏',
    group: '口令与安全',
    defaultResponse: envelope(true),
  },
  {
    key: 'isControlPassword',
    path: 'admin/isControlPassword',
    method: 'GET',
    label: '全局管控口令校验',
    group: '口令与安全',
    defaultResponse: envelope(true),
  },
  {
    key: 'verificationPassword',
    path: 'passwordType/verificationPassword',
    method: 'POST',
    label: '第三方密码校验',
    group: '口令与安全',
    defaultResponse: envelope(true),
  },
  {
    key: 'getDeviceSecretKey',
    path: 'common/getDeviceSecretKey',
    method: 'POST',
    label: '超级密码种子',
    group: '口令与安全',
    defaultResponse: envelope({ secretKey: '' }),
  },
  {
    key: 'getCertificateSignature',
    path: 'common/getCertificateSignature',
    method: 'GET',
    label: '证书签名（pinning）',
    group: '口令与安全',
    defaultResponse: envelope({ signature: '' }),
  },

  // ---------- 应用与时段 ----------
  {
    key: 'selectUseTimeByDevice',
    path: 'common/selectUseTimeByDevice',
    method: 'POST',
    label: '设备可用时段',
    group: '应用与时段',
    defaultResponse: envelope({ timeList: [] }),
  },
  {
    key: 'selectSoftwareListByUser',
    path: 'user/user/selectSoftwareListByUser',
    method: 'POST',
    label: '用户可用应用',
    group: '应用与时段',
    defaultResponse: envelope({ list: [] }),
  },
  {
    key: 'selectByUserId',
    path: 'userProtectEye/selectByUserId',
    method: 'POST',
    label: '护眼参数',
    group: '应用与时段',
    defaultResponse: envelope({ enabled: false }),
  },
  {
    key: 'getUserOffLineCode',
    path: 'common/getUserOffLineCode',
    method: 'POST',
    label: '离线码',
    group: '应用与时段',
    defaultResponse: envelope({ code: '' }),
  },
  {
    key: 'getSoftware',
    path: 'common/getSoftware',
    method: 'POST',
    label: '版本 / 升级包',
    group: '应用与时段',
    defaultResponse: envelope({ version: '', url: '' }),
  },

  // ---------- 其它 ----------
  {
    key: 'getUserInfos',
    path: 'user/user/getUserInfos',
    method: 'POST',
    label: '用户信息列表',
    group: '其它',
    defaultResponse: envelope({ list: [] }),
  },
  {
    key: 'queryGroupInfoByOrganId',
    path: 'common/queryGroupInfoByOrganId',
    method: 'POST',
    label: '分组列表',
    group: '其它',
    defaultResponse: envelope({ list: [] }),
  },
  {
    key: 'send',
    path: 'user/user/send',
    method: 'POST',
    label: '消息发送',
    group: '其它',
    defaultResponse: envelope(null),
  },
];

export const API_PRESET_GROUPS = Array.from(new Set(API_PRESETS.map((p) => p.group)));
