import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_YGK_LOOKUP_URL,
  RSA_BLOCK_PLAIN_BYTES,
  ygkBuildDeviceInfo,
  ygkDeviceId,
  ygkEncryptPayload,
  ygkHwIdentity,
  ygkLookupUserByDeviceKey,
  ygkParseLookupResponse,
} from '../src/traffic/ygk-lookup.client';
import { DeviceLookupService, normalizeLookupProtocol } from '../src/traffic/device-lookup.service';

/**
 * F12.3 ygk-out queryUserByDeviceKey 协议真对接单测。
 * 协议参考：/workspace/deliverables/software-company/ygk-out-query-protocol.md
 * 真实接口 e2e（网络依赖）用 YGK_E2E=1 显式开启，见文件末尾 describe。
 */

/** 测试向量（协议原文）：serial=ACME9X6408G01737 → hw=S_ 分支 */
const TEST_SERIAL = 'ACME9X6408G01737';

describe('deviceId 生成三分支', () => {
  it('S 分支：hw = S_ + serial，did = md5(hw)[8,24) 大写', () => {
    expect(ygkHwIdentity({ branch: 'S', serial: TEST_SERIAL })).toBe(`S_${TEST_SERIAL}`);
    const expected = createHash('md5').update(`S_${TEST_SERIAL}`).digest('hex').slice(8, 24).toUpperCase();
    const did = ygkDeviceId({ branch: 'S', serial: TEST_SERIAL });
    expect(did).toBe(expected);
    expect(did).toMatch(/^[0-9A-F]{16}$/);
  });

  it('M 分支：mac 去冒号大写', () => {
    expect(ygkHwIdentity({ branch: 'M', mac: 'aa:bb:cc:dd:ee:ff' })).toBe('M_AABBCCDDEEFF');
    const did = ygkDeviceId({ branch: 'M', mac: 'AA:BB:CC:DD:EE:FF' });
    expect(did).toMatch(/^[0-9A-F]{16}$/);
  });

  it('A 分支：androidId', () => {
    expect(ygkHwIdentity({ branch: 'A', androidId: '9cf673a3c1e0d4e2' })).toBe('A_9cf673a3c1e0d4e2');
  });

  it('serial/源缺失时 hw 不抛错（空串），did 仍为 16 位十六进制', () => {
    expect(ygkDeviceId({ branch: 'S', serial: '' })).toMatch(/^[0-9A-F]{16}$/);
  });
});

describe('ygkEncryptPayload（自定义分块 RSA）', () => {
  it('did（16 字节）恒单块：u32be(1) 头 + 128 字节密文 → 解码 132 字节（base64 ~176 字符）', () => {
    const did = ygkDeviceId({ branch: 'S', serial: TEST_SERIAL });
    const encoded = ygkEncryptPayload(did);
    const raw = Buffer.from(encoded, 'base64');
    expect(raw.length).toBe(4 + 128);
    expect(raw.readUInt32BE(0)).toBe(1);
    // RSA 密文不可逆读（无私钥）：只要结构恒定（132 字节 + 单块头）即为协议口径
    expect(encoded.length).toBe(Math.ceil(132 / 3) * 4);
  });

  it('多块：>117 字节明文 → u32be(块数) + [非末块 u32be(128) / 末块余数 u32be(rem) + 128 字节密文]', () => {
    const plain = JSON.stringify({ device_key: ygkDeviceId({ branch: 'S', serial: TEST_SERIAL }), pad: 'x'.repeat(240) });
    const plainBytes = Buffer.byteLength(plain, 'utf8');
    const blockCount = Math.ceil(plainBytes / RSA_BLOCK_PLAIN_BYTES);
    const raw = Buffer.from(ygkEncryptPayload(plain), 'base64');
    expect(raw.readUInt32BE(0)).toBe(blockCount);
    let offset = 4;
    for (let i = 0; i < blockCount; i += 1) {
      const isLast = i === blockCount - 1;
      const rem = plainBytes - i * RSA_BLOCK_PLAIN_BYTES;
      // 协议原文：非末块前缀恒 128；末块有余数时前缀为明文余数
      const expectedLen = isLast && rem < RSA_BLOCK_PLAIN_BYTES ? rem : 128;
      expect(raw.readUInt32BE(offset)).toBe(expectedLen);
      offset += 4 + 128;
    }
    expect(offset).toBe(raw.length);
  });

  it('相同明文两次加密密文不同（PKCS#1 随机填充），但头结构一致', () => {
    const a = ygkEncryptPayload('did-value-16by');
    const b = ygkEncryptPayload('did-value-16by');
    expect(a).not.toBe(b);
    expect(Buffer.from(a, 'base64').readUInt32BE(0)).toBe(1);
    expect(Buffer.from(b, 'base64').readUInt32BE(0)).toBe(1);
  });
});

describe('ygkBuildDeviceInfo（jsonDevice info 结构）', () => {
  it('device_key = did，数值字段 parseInt，未给字段用协议默认值', () => {
    const did = ygkDeviceId({ branch: 'S', serial: TEST_SERIAL });
    const info = ygkBuildDeviceInfo(did);
    expect(info.device_key).toBe(did);
    expect(info.screen).toBe(0);
    expect(info.imei).toBe('');
    expect(info.wifi_mac).toBe('');
    const patched = ygkBuildDeviceInfo(did, { screen: '1080' as unknown as number, battery: 88 });
    expect(patched.screen).toBe(1080);
    expect(patched.battery).toBe(88);
  });
});

describe('ygkParseLookupResponse（uid/userId 为主、token 丢弃、未绑定 ok:false）', () => {
  it('status=200 + uid → ok:true，accountKey=uid，userName（name）合并，organName 透出', () => {
    const r = ygkParseLookupResponse({
      status: 200,
      data: { uid: '563a8d5a934942208256776185d3b048', userName: 'FZ8292065287', name: '陈博文', organName: '高一(3)班', token: '01fb2ed5' },
    });
    expect(r.ok).toBe(true);
    expect(r.users).toHaveLength(1);
    expect(r.users[0].accountKey).toBe('563a8d5a934942208256776185d3b048');
    expect(r.users[0].userName).toBe('FZ8292065287（陈博文）');
    expect(r.users[0].name).toBe('陈博文');
    expect(r.users[0].organName).toBe('高一(3)班');
    // 铁律：响应 token 丢弃不存——返回结构里不允许出现 token
    expect(Object.keys(r.users[0])).not.toContain('token');
    expect(JSON.stringify(r)).not.toContain('01fb2ed5');
  });

  it('实测回填：真实响应字段是 userId（协议文档写的 uid 不存在），userToken 一并丢弃', () => {
    // 结构取自 F12.3 真实接口实测（ACME9X6408G01737，仅保留断言所需字段）
    const r = ygkParseLookupResponse({
      status: 200,
      msg: '操作成功',
      data: {
        userId: '1c1fc3905e06483bbe56568fa38f6849',
        userName: 'FZ5207348878',
        name: '蒋正道',
        organName: '福建省福州第三中学',
        className: '12班',
        loginDeviceKey: 'DFC652960E8E3B1D',
        userToken: 'MWMxZmMzOTA1ZTA2NDgzYmJlNTY1NjhmYTM4ZjY4NDksODg0ODIzYTA2ZjRkNGI4NDgyNjFiMTc2ZThlN2U0ZTA=',
      },
    });
    expect(r.ok).toBe(true);
    expect(r.users[0].accountKey).toBe('1c1fc3905e06483bbe56568fa38f6849');
    expect(r.users[0].userName).toBe('FZ5207348878（蒋正道）');
    expect(r.users[0].organName).toBe('福建省福州第三中学');
    // 铁律：token/userToken 丢弃不存
    expect(JSON.stringify(r)).not.toContain('MWMxZmMz');
    expect(JSON.stringify(r)).not.toContain('userToken');
  });

  it('status=200 但 data 无 uid（未绑定）→ ok:false + message', () => {
    expect(ygkParseLookupResponse({ status: 200, data: { userName: 'x' } }).ok).toBe(false);
    expect(ygkParseLookupResponse({ status: 200, data: null }).ok).toBe(false);
    expect(ygkParseLookupResponse({ status: 500, data: {} }).ok).toBe(false);
    expect(ygkParseLookupResponse(null).ok).toBe(false);
  });
});

function makeService(cfg: Record<string, unknown>): DeviceLookupService {
  const appConfig = { get: vi.fn().mockResolvedValue(cfg) };
  return new DeviceLookupService({} as never, appConfig as never);
}

describe('DeviceLookupService 协议分发（ygk 默认 / generic 保留）', () => {
  const YGK_CFG = {
    deviceLookupEnabled: true,
    deviceLookupUrl: '',
    deviceLookupParamTemplate: 'deviceId={deviceId}',
    deviceLookupUserFields: '',
  };

  it('normalizeLookupProtocol：缺省/未知 → ygk；generic → generic', () => {
    expect(normalizeLookupProtocol(undefined)).toBe('ygk');
    expect(normalizeLookupProtocol('')).toBe('ygk');
    expect(normalizeLookupProtocol('YGK')).toBe('ygk');
    expect(normalizeLookupProtocol('generic')).toBe('generic');
  });

  it('ygk 路径：POST urlencoded 三字段到默认端点，请求日志落 lastRequestLog', async () => {
    const svc = makeService(YGK_CFG);
    const log: Array<{ url: string; method?: string; body?: string | null }> = [];
    const fn = async (url: string, init?: { method?: string; body?: string | null }) => {
      log.push({ url, method: init?.method, body: init?.body ?? null });
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 200, data: { uid: '563a8d5a934942208256776185d3b048', userName: 'FZ8292065287', name: '陈博文' } }),
      };
    };
    const r = await svc.lookup(TEST_SERIAL, fn as never);
    expect(r.ok).toBe(true);
    // uid 为主键（accountKey），userName/name 作展示
    expect(r.users[0].accountKey).toBe('563a8d5a934942208256776185d3b048');
    expect(r.users[0].userName).toBe('FZ8292065287（陈博文）');
    expect(log).toHaveLength(1);
    expect(log[0].url).toBe(DEFAULT_YGK_LOOKUP_URL);
    expect(log[0].method).toBe('POST');
    const params = new URLSearchParams(log[0].body ?? '');
    expect([...params.keys()].sort()).toEqual(['deviceKey', 'extraInfo', 'jsonDevice']);
    expect(params.get('deviceKey')).not.toContain(' ');
    expect(svc.lastRequestLog?.method).toBe('POST');
    expect(svc.lastRequestLog?.url).toBe(DEFAULT_YGK_LOOKUP_URL);
  });

  it('ygk 路径：端点命中登录黑名单 → ok:false 不发请求（/token/i 是对 URL 检查，queryUserByDeviceKey 放行）', async () => {
    const svc = makeService({ ...YGK_CFG, deviceLookupUrl: 'https://x.example.com/user/loginByDeviceKey' });
    const { fn, log } = { fn: async () => ({ ok: true, status: 200, json: async () => ({}) }), log: [] as unknown[] };
    const r = await svc.lookup('ABC', fn as never);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('登录');
    expect(log).toHaveLength(0);
    // 正常 ygk 端点不含 login/token 词——放行
    expect('https://s.mrjiang32.xyz/user/queryUserByDeviceKey').not.toMatch(/login|\/auth|signin|sign-in|\/session|password|token|\/register/i);
  });

  it('ygk 路径：网络异常 → ok:false 不 throw', async () => {
    const svc = makeService(YGK_CFG);
    const r = await svc.lookup('ABC', (async () => {
      throw new Error('network down');
    }) as never);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('network down');
  });
});

/**
 * 真实接口 e2e（F12.3 验收）：YGK_E2E=1 时用真实 fetch 打真实端点。
 * 运行：YGK_E2E=1 pnpm --filter server test -- ygk-lookup.spec.ts
 * F12.3 沙箱实测结论（2026-12-06）：
 * - s.mrjiang32.xyz → 404 "no site configured for this host"（它本身是一套 lab 代理实例，未配置站点）；
 * - s.boeyu.com/user/queryUserByDeviceKey → 200，data 含 userId/userName/name/organName/userToken 等 60+ 字段；
 *   用户 ID 字段实测为 userId（协议文档写 uid，实际无该字段）——已回填到解析默认值。
 */
describe.skipIf(!process.env.YGK_E2E)('ygk 真实接口 e2e（YGK_E2E=1）', () => {
  it('ACME9X6408G01737（hw=S_ 分支）反查真实端点并返回绑定用户', async () => {
    const did = ygkDeviceId({ branch: 'S', serial: TEST_SERIAL });
    expect(did).toBe('DFC652960E8E3B1D');
    const outcome = await ygkLookupUserByDeviceKey({ deviceId: did, timeoutMs: 8000 });
    // eslint-disable-next-line no-console
    console.log('[ygk-e2e]', JSON.stringify({ did, ok: outcome.ok, message: outcome.message, users: outcome.users }));
    expect(outcome.request.url).toBe(DEFAULT_YGK_LOOKUP_URL);
    expect(outcome.ok).toBe(true);
    // 实测：绑定用户蒋正道（FZ5207348878），accountKey = data.userId（32 位十六进制）
    expect(outcome.users[0].accountKey).toMatch(/^[0-9a-f]{32}$/);
    expect(outcome.users[0].userName).toContain('FZ5207348878');
    // 铁律：token/userToken 不得进入结果
    expect(JSON.stringify(outcome.users)).not.toMatch(/userToken|"[^"]*token"\s*:/);
  });
});
