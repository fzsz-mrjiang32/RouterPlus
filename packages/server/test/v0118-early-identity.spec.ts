import { describe, expect, it } from 'vitest';
import {
  earlyIdentityFields,
  type DeviceIdentityResolution,
} from '../src/traffic/identity-merge.service';

/**
 * v0.11.8：早退路径（WAF / IP 封禁 / 设备封禁 / drop）在入库前自动反查设备号，
 * 把真人身份直接写进落库记录，减少人工到详情页点「重试反查」。
 *
 * 本轮改动把「反查结果如何落到落库字段」的决策抽成纯函数 earlyIdentityFields，
 * 这里把它的口径钉住：命中写真人、未命中保留调用方原口径、命中无展示名时回退。
 */

const DID = '0974E2C36D565AB9';
const UID = '5209988076af4a34b4aadc76912a5367';

function hit(over: Partial<DeviceIdentityResolution> = {}): DeviceIdentityResolution {
  return {
    ok: true,
    message: null,
    deviceId: DID,
    accountKey: UID,
    userName: 'FZ4779118240（王玉玲）',
    encryptedToken: 'enc',
    ...over,
  };
}

function miss(): DeviceIdentityResolution {
  return {
    ok: false,
    message: '反查未返回绑定用户',
    deviceId: DID,
    accountKey: null,
    userName: null,
    encryptedToken: null,
  };
}

describe('v0.11.8 早退路径入库前身份决策', () => {
  it('反查命中真人：写入真人 accountKey / userName（不再停留裸设备号）', () => {
    const fields = earlyIdentityFields(hit(), { accountKey: 'did-as-account', userName: null });
    expect(fields).toEqual({ accountKey: UID, userName: 'FZ4779118240（王玉玲）' });
  });

  it('反查未命中（ok:false）：保留调用方原口径，不误写真人', () => {
    const fields = earlyIdentityFields(miss(), { accountKey: 'did-as-account', userName: '待识别' });
    expect(fields).toEqual({ accountKey: 'did-as-account', userName: '待识别' });
  });

  it('identity 为空（无设备号 / 未装配服务）：保留 fallback', () => {
    const fields = earlyIdentityFields(null, { accountKey: 'sanitized-device-key', userName: null });
    expect(fields).toEqual({ accountKey: 'sanitized-device-key', userName: null });
  });

  it('命中但 userName 为空：userName 回退调用方值，accountKey 仍写真人', () => {
    const fields = earlyIdentityFields(hit({ userName: null }), {
      accountKey: 'did-as-account',
      userName: '兜底展示名',
    });
    expect(fields).toEqual({ accountKey: UID, userName: '兜底展示名' });
  });

  it('命中但 accountKey 为空：视为未命中，保留 fallback（防设备号冒充账号）', () => {
    const fields = earlyIdentityFields(hit({ accountKey: null }), {
      accountKey: 'sanitized-device-key',
      userName: null,
    });
    expect(fields).toEqual({ accountKey: 'sanitized-device-key', userName: null });
  });

  it('undefined 入参同样安全回退', () => {
    expect(earlyIdentityFields(undefined, { accountKey: null, userName: null })).toEqual({
      accountKey: null,
      userName: null,
    });
  });
});
