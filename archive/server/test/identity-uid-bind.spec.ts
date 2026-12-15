import { describe, expect, it } from 'vitest';
import { IdentityService } from '../src/traffic/identity.service';

/**
 * v0.11.3 回归：走 uid 的请求必须能命中已建档真人。
 *
 * 场景：登录响应建档时把 uid（32 位 hex）记为 accountKey；
 * 之后的业务请求（日志上报 / 锁屏轮询 / 状态查询）只带 `uid`，
 * 既没有 device_key（只有 16 位 deviceId）也没有 token。
 * 过去 resolve 只查 byDevice / byToken，这类请求 known=null，流量落到裸设备号。
 */
describe('uid 请求绑定用户', () => {
  const UID = '5209988076af4a34b4aadc76912a5367'; // 32 位 hex
  const DEVICE_ID = 'a1b2c3d4e5f60718'; // 16 位 hex 短设备号

  it('登录建档后，仅凭 uid 就能反查真人（无 deviceKey / token）', () => {
    const svc = new IdentityService();
    // 登录响应建档：accountKey=uid, userName=真人, deviceKey 是明文设备号
    svc.remember({ token: 'user-token-abc', accountKey: UID, userName: 'FZ4779118240（王玉玲）', deviceKey: DEVICE_ID });

    const hit = svc.resolve({ accountKey: UID });
    expect(hit).not.toBeNull();
    expect(hit?.userName).toBe('FZ4779118240（王玉玲）');
    expect(hit?.accountKey).toBe(UID);
  });

  it('16 位短设备号不当 accountKey 反查（防误伤）', () => {
    const svc = new IdentityService();
    svc.remember({ accountKey: DEVICE_ID, userName: '不该命中', deviceKey: DEVICE_ID });
    // 短号不进 byAccount，resolve(accountKey=短号) 应为空
    expect(svc.resolve({ accountKey: DEVICE_ID })).toBeNull();
  });

  it('仅带 uid 的请求里抽出的 userKey 与建档 uid 一致时命中', () => {
    const svc = new IdentityService();
    svc.remember({ token: 't', accountKey: UID, userName: '张三', deviceKey: null });

    // 模拟 proxy.middleware：extractUserKey 从 body JSON 拿到 uid
    const ctx = {
      headers: {},
      query: {},
      body: null,
      rawBodyText: JSON.stringify({ userId: UID, deviceId: DEVICE_ID }),
      method: 'POST',
      path: 'appStartLog/insertAppStartLogNew',
    };
    const userKey = svc.extractUserKey(ctx);
    expect(userKey).toBe(UID);

    const known = svc.resolve({ accountKey: userKey });
    expect(known?.userName).toBe('张三');
  });

  it('deviceKey / token 命中优先于 accountKey', () => {
    const svc = new IdentityService();
    svc.remember({ token: 'tok', accountKey: UID, userName: 'A', deviceKey: 'dev-A' });
    svc.remember({ token: 'tok2', accountKey: 'other-uid', userName: 'B', deviceKey: 'dev-B' });

    const hit = svc.resolve({ deviceKey: 'dev-B', tokenHash: svc.hashToken('tok2'), accountKey: UID });
    expect(hit?.userName).toBe('B');
  });
});
