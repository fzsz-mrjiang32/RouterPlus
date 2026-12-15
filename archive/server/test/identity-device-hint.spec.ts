import { describe, expect, it } from 'vitest';
import type { IdentityModule } from '@prisma/client';
import {
  accountKeyFromDeviceClue,
  extractDeviceIdHints,
  isDeviceIdHintKey,
  isHumanIdentity,
  isLongUid,
  isShortDeviceId,
  normalizeDeviceId,
  pickShortDeviceId,
} from '../src/gateway/device-id-hints';
import { IdentityRunnerService } from '../src/gateway/identity-runner.service';
import { extractDeviceIds } from '../src/traffic/device-identity';
import { YGK_PUBLIC_KEY_SPKI_HEX, ygkEncryptPayload } from '../src/traffic/ygk-lookup.client';

const DID = '0974E2C36D565AB9';
const UID = '5209988076af4a34b4aadc76912a5367';

const boeyuModule = { id: 'mod1', kind: 'boeyu', enabled: true } as unknown as IdentityModule;
const headerModule = { id: 'mod2', kind: 'header', enabled: true } as unknown as IdentityModule;

function makeRunner(): IdentityRunnerService {
  return new IdentityRunnerService({
    remember: () => undefined,
    extractDeviceKey: () => null,
    extractToken: () => null,
  } as never);
}

describe('v0.9.6 16 位 hex 识别与误伤防护', () => {
  it('16 位 hex 是设备号；32 位 uid / FZ 账号 / 中文名不是', () => {
    expect(isShortDeviceId(DID)).toBe(true);
    expect(isShortDeviceId(DID.toLowerCase())).toBe(true);
    expect(isShortDeviceId(UID)).toBe(false);
    expect(isLongUid(UID)).toBe(true);
    expect(isHumanIdentity('FZ4779118240')).toBe(true);
    expect(isHumanIdentity('王玉玲')).toBe(true);
    expect(isHumanIdentity(DID)).toBe(false);
  });

  it('归一化：16 位 hex 转大写，RSA 密文丢弃', () => {
    expect(normalizeDeviceId(DID.toLowerCase())).toBe(DID);
    const blob = ygkEncryptPayload(DID);
    expect(blob.length).toBeGreaterThan(96);
    expect(normalizeDeviceId(blob)).toBeNull();
    expect(pickShortDeviceId([blob, UID, DID.toLowerCase()])).toBe(DID);
  });

  it('设备线索不冒充 accountKey；真人字段原样保留', () => {
    expect(accountKeyFromDeviceClue(DID)).toBeNull();
    expect(accountKeyFromDeviceClue(ygkEncryptPayload(DID))).toBeNull();
    expect(accountKeyFromDeviceClue(UID)).toBe(UID);
    expect(accountKeyFromDeviceClue('FZ4779118240（王玉玲）')).toBe('FZ4779118240（王玉玲）');
    expect(YGK_PUBLIC_KEY_SPKI_HEX.length).toBeGreaterThan(0);
  });
});

describe('v0.9.6 客户端 request 字段变体识别', () => {
  it('字段名大小写不敏感：boeyu_device_id / boeyu_share_device_id / device_id / DEVICE_KEY', () => {
    for (const key of [
      'boeyu_device_id',
      'BOEYU_DEVICE_ID',
      'boeyu_share_device_id',
      'device_id',
      'DEVICE_ID',
      'deviceId',
      'DEVICE_KEY',
    ]) {
      expect(isDeviceIdHintKey(key)).toBe(true);
    }
    expect(isDeviceIdHintKey('userName')).toBe(false);
    expect(isDeviceIdHintKey('uid')).toBe(false);
  });

  it('header / query / form / JSON body 都能抽到同一 did（去重）', () => {
    const fromHeaders = extractDeviceIdHints({
      headers: { Boeyu_Device_Id: DID.toLowerCase(), DEVICE_KEY: 'irrelevant' },
    });
    expect(fromHeaders).toContain(DID);

    const fromQuery = extractDeviceIdHints({ query: { boeyu_share_device_id: DID } });
    expect(fromQuery).toEqual([DID]);

    const fromForm = extractDeviceIdHints({
      rawBodyText: `boeyu_device_id=${DID.toLowerCase()}&DEVICE_KEY=${encodeURIComponent(ygkEncryptPayload(DID))}`,
    });
    expect(fromForm).toContain(DID);
    expect(fromForm.some((v) => v.length > 96)).toBe(false);

    const fromJson = extractDeviceIdHints({
      body: { data: { device_id: DID } },
    });
    expect(fromJson).toEqual([DID]);
  });

  it('traffic.deviceIds 提取也识别 boeyu 变体，但不吃 device_key 密文', () => {
    const ids = extractDeviceIds({
      query: { boeyu_device_id: DID } as Record<string, string>,
      reqContentType: 'application/x-www-form-urlencoded',
      reqBodyText: `device_key=${encodeURIComponent(ygkEncryptPayload(DID))}`,
    });
    expect(ids).toContain(DID);
    expect(ids.some((v) => v.length > 96)).toBe(false);
  });

  it('inspect：header 模块不把 did 写成 accountKey，并给出 deviceIdHint', () => {
    const hint = makeRunner().inspect(headerModule, {
      headers: { 'x-user-name': 'some-user', 'boeyu_device_id': DID },
      query: {},
      body: null,
      method: 'GET',
      path: 'user/getUserInfos',
    });
    expect(hint.deviceIdHint).toBe(DID);
    expect(hint.direct?.accountKey).not.toBe(DID);
  });

  it('onJsonResponse：响应里只有 did 时不建立真人 accountKey', () => {
    const ctx = { headers: {}, query: {}, body: null, method: 'POST', path: 'user/user/getUserInfos' };
    const hit = makeRunner().onJsonResponse(
      boeyuModule,
      ctx,
      { status: 200, data: { deviceId: DID, name: '' } },
      { token: 'tok', deviceKey: null, isSessionEndpoint: true, isStrategy: false },
    );
    expect(hit).toBeNull();
  });

  it('onJsonResponse：32 位 uid / FZ 账号 / 中文名仍正常识别，不被误伤', () => {
    const ctx = { headers: {}, query: {}, body: null, method: 'POST', path: 'user/user/getUserStatus' };
    const hit = makeRunner().onJsonResponse(
      boeyuModule,
      ctx,
      { status: 200, data: { userId: UID, userName: 'FZ4779118240', name: '王玉玲' } },
      { token: 'tok', deviceKey: DID, isSessionEndpoint: true, isStrategy: false },
    );
    expect(hit?.accountKey).toBe(UID);
    expect(hit?.userName).toBe('FZ4779118240（王玉玲）');
    expect(hit?.deviceIdHint).toBe(DID);
  });

  it('loginRecord：did 只落到 deviceKey，不冒充 accountKey', () => {
    const rec = makeRunner().loginRecord(
      boeyuModule,
      { status: 200, data: { deviceId: DID } },
      { token: null, deviceKey: DID },
    );
    expect(rec?.accountKey).toBe('unknown');
    expect(rec?.deviceKey).toBe(DID);
    expect(rec?.deviceIdHint).toBe(DID);
  });
});
