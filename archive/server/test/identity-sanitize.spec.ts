import { describe, expect, it, vi } from 'vitest';
import {
  isDeviceKeyField,
  isEncryptedBlob,
  isPureBase64Blob,
  sanitizeIdentityValue,
  sanitizeTokenValue,
} from '../src/common/identity-sanitize';
import { IdentityService } from '../src/traffic/identity.service';
import { isEncryptedBlob as webIsEncryptedBlob } from '../../web/src/utils/identity-display';

/**
 * F12.1 加密 deviceKey 长串污染身份展示——提取过滤 + 渲染过滤单测。
 * 现象样本：会话/IP 身份卡片的 USERNAME 行出现 RSA 加密 deviceKey 长串。
 */

/** 用户反馈的污染样本（RSA 1024bit 密文 base64，189 字符） */
const POLLUTED_DEVICE_KEY =
  'AAAAAbmt1Y/4R9eFiEzXzhNtOgTDNNVa8nWNtaW3X4I78aKLbRRgf6f4fQij94GjDEyeqmOK2YGGjJHLsT0R9F+0QZa0N+0U0sXZEzvDoTGML5jOMg7oQi+o5cLhiGCiDVjrAkKfxHAvRVef6iWWeS7zsLfXCdk7TaJ0+/7cTyLlsQ6c';
/** 正常 uid（用户口径主键） */
const NORMAL_UID = '563a8d5a934942208256776185d3b048';
/** 正常展示名 */
const NORMAL_NAME = 'FZ8292065287（陈博文）';

describe('isEncryptedBlob（值启发式，两层规则）', () => {
  it('规则 2a：长度 >96 且整串纯 base64 → 加密串', () => {
    expect(isEncryptedBlob(POLLUTED_DEVICE_KEY)).toBe(true);
    expect(isEncryptedBlob(` ${POLLUTED_DEVICE_KEY} `)).toBe(true);
    expect(isPureBase64Blob(POLLUTED_DEVICE_KEY)).toBe(true);
  });

  it('规则 2b：含连续 60+ 无空格 base64 字符（密文特征）→ 加密串', () => {
    const run = 'A'.repeat(80);
    // 总长 >96、整串非纯 base64，但内嵌 80 连续密文特征
    expect(isEncryptedBlob(`${'z'.repeat(20)} ${run} y`)).toBe(true);
    expect(isEncryptedBlob(`${'a'.repeat(59)} ${'b'.repeat(59)}`)).toBe(false);
  });

  it('正常身份值不误伤：uid / 用户名 / 短 deviceKey / JWT', () => {
    expect(isEncryptedBlob(NORMAL_UID)).toBe(false);
    expect(isEncryptedBlob(NORMAL_NAME)).toBe(false);
    expect(isEncryptedBlob('6C5B2636DF447485')).toBe(false);
    // 32 位 hex uid 不足 60 连续段阈值（hex 属于 base64 字符集但长度不够）
    expect(isEncryptedBlob('a'.repeat(96))).toBe(false);
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'ab-_12cd'.repeat(20)}.sig`;
    expect(isEncryptedBlob(jwt)).toBe(false);
  });

  it('长度 ≤96 的纯 base64 不是加密串（不误伤长 token）', () => {
    expect(isEncryptedBlob('A'.repeat(96))).toBe(false);
    expect(isEncryptedBlob('A'.repeat(97))).toBe(true);
  });

  it('非字符串 / 空串安全', () => {
    expect(isEncryptedBlob(null)).toBe(false);
    expect(isEncryptedBlob(undefined)).toBe(false);
    expect(isEncryptedBlob(123)).toBe(false);
    expect(isEncryptedBlob('')).toBe(false);
  });
});

describe('isDeviceKeyField（规则①：字段名含 deviceKey 一律不作为身份记录）', () => {
  it('大小写与分隔符变体全部命中', () => {
    expect(isDeviceKeyField('deviceKey')).toBe(true);
    expect(isDeviceKeyField('DEVICE_KEY')).toBe(true);
    expect(isDeviceKeyField('device-key')).toBe(true);
    expect(isDeviceKeyField('Device_Key')).toBe(true);
    expect(isDeviceKeyField('jsonDeviceKey')).toBe(true);
  });

  it('非 deviceKey 字段名不命中', () => {
    expect(isDeviceKeyField('uid')).toBe(false);
    expect(isDeviceKeyField('userName')).toBe(false);
    expect(isDeviceKeyField('deviceId')).toBe(false);
    expect(isDeviceKeyField('')).toBe(false);
  });
});

describe('sanitizeIdentityValue / sanitizeTokenValue', () => {
  it('加密串直接丢弃（返回 null）', () => {
    expect(sanitizeIdentityValue(POLLUTED_DEVICE_KEY)).toBeNull();
    expect(sanitizeIdentityValue(`  ${POLLUTED_DEVICE_KEY}\n`)).toBeNull();
  });

  it('正常值原样保留（trim）', () => {
    expect(sanitizeIdentityValue(NORMAL_UID)).toBe(NORMAL_UID);
    expect(sanitizeIdentityValue(' FZ8292065287 ')).toBe('FZ8292065287');
    expect(sanitizeIdentityValue(null)).toBeNull();
    expect(sanitizeIdentityValue('')).toBeNull();
  });

  it('token：严格口径（>96 纯 base64 丢弃）；JWT 不受影响', () => {
    expect(sanitizeTokenValue(POLLUTED_DEVICE_KEY)).toBeNull();
    expect(sanitizeTokenValue('01fb2ed5')).toBe('01fb2ed5');
    const jwt = `h.${'ab-_12cd'.repeat(20)}.s`;
    expect(sanitizeTokenValue(jwt)).toBe(jwt);
  });

  it('误伤检查（QA 补充）：真实感 JWT 在 token 链路不误杀', () => {
    // jwt.io 官方样例（HS256），payload 段含 60+ 连续字母数字——
    // 证明 token 链路走严格口径（sanitizeTokenValue / isPureBase64Blob），不受 60+ 连续段规则影响。
    const jwtIoSample =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    expect(sanitizeTokenValue(jwtIoSample)).toBe(jwtIoSample);
    // RS256 长签名（60+ 连续段同样存在）也不误杀
    const rs256Jwt = `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${'a'.repeat(80)}.sig`;
    expect(sanitizeTokenValue(rs256Jwt)).toBe(rs256Jwt);
  });

  it('误伤检查（QA 补充）：数字 ID / 100 位纯数字长串边界口径', () => {
    // 正常数字 ID（远短于 96）不误杀
    expect(sanitizeIdentityValue('1234567890')).toBe('1234567890');
    expect(sanitizeIdentityValue('9223372036854775807')).toBe('9223372036854775807');
    // 口径备忘：>96 位纯数字在字符集上属于"纯 base64"，按规则 2a 判为加密串丢弃——
    // 这是 Q 拍板的既定取舍（真实业务无 96+ 位数字 ID），此处固化行为防无声漂移。
    expect(isEncryptedBlob('1'.repeat(97))).toBe(true);
  });

  it('口径备忘（QA 注记）：真实感 JWT 在 userName/accountKey 层会被规则 2b 命中', () => {
    // 规则 2b（60+ 连续 base64 段）是 Q 拍板的既定取舍：userName/accountKey 层宁可错杀
    // 超长密文段（JWT 形态的 userName 属异常流量）；token 链路已由严格口径保护（上一用例）。
    // 此断言固化现状，防止有人"顺手"放宽 2b 时无回归信号。
    const jwtIoSample =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    expect(isEncryptedBlob(jwtIoSample)).toBe(true);
  });
});

describe('IdentityService 提取过滤（form/urlencoded 身份提取链）', () => {
  const svc = new IdentityService();
  const req = (body: string) => ({ headers: {}, query: {}, rawBodyText: body });

  it('extractUserKey：devicekey 命名字段不作为身份记录', () => {
    expect(svc.extractUserKey(req('devicekey=6C5B2636DF447485'))).toBeNull();
    expect(svc.extractUserKey({ headers: { DeviceKey: '6C5B2636DF447485' }, query: {} })).toBeNull();
  });

  it('extractUserKey：加密长串（uid=密文）直接丢弃', () => {
    expect(svc.extractUserKey(req(`uid=${encodeURIComponent(POLLUTED_DEVICE_KEY)}`))).toBeNull();
    // 加密串伪装成 device_key 塞进 uid 位——字段名层拦截
    expect(svc.extractUserKey(req('uid=563a8d5a934942208256776185d3b048'))).toBe(NORMAL_UID);
  });

  it('extractToken：token=加密串 → null；正常 token 保留', () => {
    expect(svc.extractToken(req(`token=${encodeURIComponent(POLLUTED_DEVICE_KEY)}`))).toBeNull();
    expect(svc.extractToken(req('token=01fb2ed5'))).toBe('01fb2ed5');
    expect(svc.extractToken({ headers: { authorization: `Bearer ${POLLUTED_DEVICE_KEY}` }, query: {} })).toBeNull();
  });

  it('remember：userName / accountKey 命中加密串 → 不记录（不留 null 污染）', () => {
    svc.remember({
      deviceKey: '6C5B2636DF447485',
      token: '01fb2ed5',
      accountKey: POLLUTED_DEVICE_KEY,
      userName: POLLUTED_DEVICE_KEY,
    });
    const hit = svc.resolve({ deviceKey: '6C5B2636DF447485' });
    expect(hit).not.toBeNull();
    expect(hit!.accountKey).toBeNull();
    expect(hit!.userName).toBeNull();
  });

  it('remember：加密串覆盖不清掉已知的正常身份（保留 seed）', () => {
    svc.remember({ deviceKey: 'AAAA1111BBBB2222', accountKey: NORMAL_UID, userName: NORMAL_NAME });
    svc.remember({ deviceKey: 'AAAA1111BBBB2222', accountKey: POLLUTED_DEVICE_KEY, userName: POLLUTED_DEVICE_KEY });
    const hit = svc.resolve({ deviceKey: 'AAAA1111BBBB2222' });
    expect(hit!.accountKey).toBe(NORMAL_UID);
    expect(hit!.userName).toBe(NORMAL_NAME);
  });
});

describe('F12.1 渲染过滤（web/utils/identity-display 与服务端同一启发式）', () => {
  it('web 端 isEncryptedBlob 与服务端判定一致', () => {
    for (const v of [POLLUTED_DEVICE_KEY, NORMAL_UID, NORMAL_NAME, '6C5B2636DF447485', '']) {
      expect(webIsEncryptedBlob(v)).toBe(isEncryptedBlob(v));
    }
  });
});
