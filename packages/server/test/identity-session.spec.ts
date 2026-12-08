import { describe, expect, it } from 'vitest';
import { IdentityRunnerService } from '../src/gateway/identity-runner.service';
import { ProtocolService } from '../src/protocol/protocol.service';
import type { IdentityModule } from '@prisma/client';

/**
 * 会话采集回归：
 * 用户反馈 getUserStatus 的响应带完整身份（userId/userName/name）却没建会话——
 * 根因是该路径不在 protocol.yaml 的 sessionEndpoints 里。
 */

const boeyuModule = {
  id: 'mod1',
  kind: 'boeyu',
  enabled: true,
} as unknown as IdentityModule;

function makeRunner(): IdentityRunnerService {
  const remembered: unknown[] = [];
  const identity = { remember: (x: unknown) => remembered.push(x) } as never;
  return new IdentityRunnerService(identity);
}

/** 现场抓包：POST /user/user/getUserStatus 的真实响应结构 */
const getUserStatusEnvelope = {
  status: 200,
  msg: null,
  data: {
    userId: '5209988076af4a34b4aadc76912a5367',
    userName: 'FZ4779118240',
    adminId: '7b8c40f3c8c849e3a55628d233d4980',
    adminName: '18039508511',
    name: '王玉玲',
    phone: '',
    sex: 0,
    userState: 2,
  },
};

describe('getUserStatus 会话采集', () => {
  it('protocol.yaml 把 getUserStatus 视为会话端点', () => {
    const protocol = new ProtocolService();
    expect(protocol.isSessionEndpoint('user/user/getUserStatus')).toBe(true);
    // 登录端点不受影响
    expect(protocol.isSessionEndpoint('user/userLoginByDeviceKey')).toBe(true);
    expect(protocol.isSessionEndpoint('some/random/path')).toBe(false);
  });

  it('getUserStatus 响应能建立会话，展示名带真实姓名', () => {
    const runner = makeRunner();
    const rec = runner.loginRecord(boeyuModule, getUserStatusEnvelope, {
      token: 'tok',
      deviceKey: 'dev1',
    });
    expect(rec).not.toBeNull();
    expect(rec?.accountKey).toBe('5209988076af4a34b4aadc76912a5367');
    expect(rec?.userName).toBe('FZ4779118240（王玉玲）');
    expect(rec?.deviceKey).toBe('dev1');
  });

  it('onJsonResponse 在会话端点上补全身份并 remember', () => {
    const runner = makeRunner();
    const hit = runner.onJsonResponse(
      boeyuModule,
      { headers: {}, query: {}, body: null, method: 'POST', path: 'user/user/getUserStatus' },
      getUserStatusEnvelope,
      { token: 'tok', deviceKey: 'dev1', isSessionEndpoint: true, isStrategy: false },
    );
    expect(hit).not.toBeNull();
    expect(hit?.userName).toBe('FZ4779118240（王玉玲）');
    expect(hit?.accountKey).toBe('5209988076af4a34b4aadc76912a5367');
  });

  it('只有 name 没有 userName 时也能取到人名', () => {
    const runner = makeRunner();
    const rec = runner.loginRecord(
      boeyuModule,
      { status: 200, msg: null, data: { userId: 'u1', name: '王玉玲' } },
      { token: null, deviceKey: 'dev1' },
    );
    expect(rec?.userName).toBe('王玉玲');
    expect(rec?.accountKey).toBe('u1');
  });

  it('非 boeyu 模块不采集', () => {
    const runner = makeRunner();
    const rec = runner.loginRecord(
      { id: 'm2', kind: 'header', enabled: true } as unknown as IdentityModule,
      getUserStatusEnvelope,
      { token: null, deviceKey: 'dev1' },
    );
    expect(rec).toBeNull();
  });
});
