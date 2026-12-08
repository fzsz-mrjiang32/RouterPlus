/**
 * 协议常量集中在本文件（与 packages/server/config/protocol.yaml 保持同步）。
 * 注意：这里的路径来自需求 1.2 节，禁止改名。
 */
export const PROTOCOL = {
  deviceKeyLogin: { method: 'POST', path: 'user/userLoginByDeviceKey' },
  userNameLogin: { method: 'POST', path: 'user/userLoginByBoeyuUserName' },
  qrCodeLogin: { method: 'POST', path: 'user/groupQrCodeLogin' },
  userStatus: { method: 'GET', path: 'user/user/getUserStatus' },
  // 需求 1.2 中"退出管控口令校验"的方法被截断，4.2 节预置规则明确为 POST
  logoutControl: { method: 'POST', path: 'user/user/userLogoutControl' },
  changeManageState: { method: 'POST', path: 'xxx/changeManageState' },
  deviceActionLog: { method: 'POST', path: 'deviceActionLog/insertDeviceActionLog' },
  certificateSignature: { method: 'GET', path: 'common/getCertificateSignature' },
} as const;

export interface Envelope<T = unknown> {
  status: number;
  msg: string;
  data: T;
}

export const EXIT = {
  OK: 0,
  GENERIC: 1,
  TOKEN_NOT_FOUND: 2,
  BUSINESS_FAILED: 3,
  NETWORK: 4,
} as const;
