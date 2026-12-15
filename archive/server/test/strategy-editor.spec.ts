import { describe, expect, it } from 'vitest';
import { StrategyService, normalizePolicy } from '../src/strategy/strategy.service';
import { STRATEGY_COMPONENTS_CATALOG, STRATEGY_TOP_LEVEL_KEYS } from '../src/strategy/strategy-schema';

/**
 * 策略编辑器回归（F13）。
 *
 * 样本结构取自云管控 3.192.0 APK 逆向的 ServerSafePolicy
 * （com.boeyu.launcher.manage.control.ServerSafePolicy），字段名逐字对齐。
 */

const service = new StrategyService({} as never);

/** 线上真实形状的响应（精简到覆盖全部 15 个顶层字段） */
const envelope = {
  status: 200,
  msg: null,
  data: {
    randomNum: 1735000000000,
    originalInterfaceList: 'a,b',
    boeyuInputList: ['com.sohu.inputmethod.sogou'],
    strategy: {
      strategyId: 'st-1',
      strategyName: '一年级默认策略',
      strategyType: 1,
      dependentName: '',
      otherUrl: '',
      machineBindFlag: 1,
      parentBindState: 2,
      deviceShutdown: { actionType: 0, startTime: '22:00', endTime: '06:00', workingDay: '1,2,3', state: 2 },
    },
    strategySoftwareRule: {
      defaultDesktopPackageName: 'com.boeyu.launcher',
      defaultBrowser: 'com.android.browser',
      networkMode: 1,
      installWhitePackageName: 'com.tencent.mm',
    },
    strategySoftware: [
      { packageName: 'com.tencent.mm', name: '微信', versionCode: 2400, size: 1024, autoRun: 1 },
    ],
    strategySoftwareWhiteList: [{ packageName: 'com.tencent.mm', isDisableNetwork: false, whiteList: '' }],
    strategyBrowserWhiteList: [{ whiteUrlList: 'https://a.com', useStartTime: '08:00:00', useEndTime: '20:00:00' }],
    strategyComponents: [
      { StrategyComponentId: 1001, appName: '微信', componentCode: '1001,1002', state: '1' },
      { StrategyComponentId: 2001, appName: 'QQ', componentCode: '2001', state: '0' },
    ],
    strategyDeviceInterface: { deviceInterfaceFlagList: '1000,1001,1002' },
    orderTask: { orderTaskDetails: [] },
    repeatTimeTask: { timeTaskId: 't1', repeatDay: '1,2', repeatTimeTaskDetails: [] },
    softwareTime: { softwareTimeName: '默认', details: [] },
    stockade: { stockadeId: 's1', stockadeDetails: [] },
    desktopTheme: {
      desktopThemeId: 'd1',
      desktopThemeName: '默认桌面',
      statusBarStyle: 16,
      navigationBarStyle: 16,
      plusState: 1,
      softwares: [
        { desktopThemeSoftwarePackageName: 'com.tencent.mm', order: 0, isControl: 1 },
        { desktopThemeSoftwarePackageName: 'com.tencent.mobileqq', order: 1, isControl: 1 },
      ],
    },
  },
};

describe('parse：四种输入形态', () => {
  it('完整信封：policy 是 data 本体，15 个顶层字段齐全', () => {
    const r = service.parse(JSON.stringify(envelope));
    expect(r.ok).toBe(true);
    expect(r.hadEnvelope).toBe(true);
    expect(r.envelope.status).toBe(200);
    for (const key of STRATEGY_TOP_LEVEL_KEYS) {
      expect(r.policy).toHaveProperty(key);
    }
    expect((r.policy.strategy as Record<string, unknown>).strategyName).toBe('一年级默认策略');
  });

  it('裸 data：自动补信封，不再重复包一层', () => {
    const r = service.parse(JSON.stringify(envelope.data));
    expect(r.ok).toBe(true);
    expect(r.hadEnvelope).toBe(false);
    expect((r.policy.strategy as Record<string, unknown>).strategyId).toBe('st-1');
  });

  it('双重编码：字符串里再套一层 JSON', () => {
    const r = service.parse(JSON.stringify(JSON.stringify(envelope)));
    expect(r.ok).toBe(true);
    expect(r.issues.some((i) => i.message.includes('双重编码'))).toBe(true);
  });

  it('坏 JSON：不抛异常，返回 error 级问题', () => {
    const r = service.parse('{ not json');
    expect(r.ok).toBe(false);
    expect(r.issues[0].level).toBe('error');
  });
});

describe('normalize：吸收上游三种不一致', () => {
  it('StrategyComponentId 首字母大写，strategyComponentId 别名归一', () => {
    const p = normalizePolicy({
      strategyComponents: [{ strategyComponentId: 1011, appName: '微信', componentCode: '1011', state: '1' }],
    });
    const list = p.strategyComponents as Record<string, unknown>[];
    expect(list[0].StrategyComponentId).toBe(1011);
    expect(list[0]).not.toHaveProperty('strategyComponentId');
  });

  it('state 支持 "true"/"1"/布尔三种写法，统一成 "1"/"0"', () => {
    const p = normalizePolicy({
      strategyComponents: [
        { StrategyComponentId: 1001, state: 'true' },
        { StrategyComponentId: 1002, state: true },
        { StrategyComponentId: 1003, state: '0' },
      ],
    });
    const list = p.strategyComponents as Record<string, unknown>[];
    expect(list.map((c) => c.state)).toEqual(['1', '1', '0']);
  });

  it('组件 id 重复时只留第一条', () => {
    const p = normalizePolicy({
      strategyComponents: [
        { StrategyComponentId: 1001, state: '1' },
        { StrategyComponentId: 1001, state: '0' },
      ],
    });
    expect((p.strategyComponents as unknown[]).length).toBe(1);
  });

  it('softwareTime 单元素数组拍平成对象', () => {
    const p = normalizePolicy({ softwareTime: [{ softwareTimeName: 'x', details: [] }] });
    expect(Array.isArray(p.softwareTime)).toBe(false);
    expect((p.softwareTime as Record<string, unknown>).softwareTimeName).toBe('x');
  });

  it('strategySoftwareRule.networkMode 缺省补 1（客户端 Integer 拿到 null 会崩）', () => {
    const p = normalizePolicy({ strategySoftwareRule: { defaultBrowser: 'x' } });
    expect((p.strategySoftwareRule as Record<string, unknown>).networkMode).toBe(1);
  });

  it('桌面图标 order 重复时按数组下标重排', () => {
    const p = normalizePolicy({
      desktopTheme: { softwares: [{ order: 0 }, { order: 0 }, { order: 5 }] },
    });
    const softwares = (p.desktopTheme as Record<string, unknown>).softwares as Record<string, unknown>[];
    expect(softwares.map((s) => s.order)).toEqual([0, 1, 2]);
  });

  it('未知字段保留（编辑器保存不能丢上游新字段）', () => {
    const p = normalizePolicy({ brandNewField: { a: 1 } });
    expect(p.brandNewField).toEqual({ a: 1 });
  });
});

describe('validate：分级问题', () => {
  it('未知顶层字段只提醒，不拦保存', () => {
    const issues = service.parse(JSON.stringify({ ...envelope.data, somethingNew: 1 })).issues;
    const hit = issues.find((i) => i.path === 'somethingNew');
    expect(hit?.level).toBe('warn');
  });

  it('类型不符是 error', () => {
    const bad = JSON.parse(JSON.stringify(envelope));
    bad.data.strategy.strategyType = 'abc';
    const r = service.parse(JSON.stringify(bad));
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.path === 'strategy.strategyType' && i.level === 'error')).toBe(true);
  });

  it('组件码表外的 id 提醒，不拦', () => {
    const r = service.parse(
      JSON.stringify({ strategyComponents: [{ StrategyComponentId: 9999, appName: '微信', state: '1' }] }),
    );
    expect(r.ok).toBe(true);
    expect(r.issues.some((i) => i.message.includes('不在客户端码表'))).toBe(true);
  });

  it('组件 appName 与码表归属不一致时提醒（客户端按 appName 匹配会失效）', () => {
    const r = service.parse(
      JSON.stringify({ strategyComponents: [{ StrategyComponentId: 1001, appName: 'QQ', state: '1' }] }),
    );
    expect(r.issues.some((i) => i.message.includes('属于「微信」'))).toBe(true);
  });

  it('绑定应用缺包名是 error', () => {
    const r = service.parse(JSON.stringify({ strategySoftware: [{ name: '无包名' }] }));
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.path === 'strategySoftware[0].packageName')).toBe(true);
  });

  it('变更戳为 0 时提醒（设备不会重新应用）', () => {
    const r = service.parse(JSON.stringify({ randomNum: 0 }));
    expect(r.issues.some((i) => i.path === 'randomNum' && i.level === 'warn')).toBe(true);
  });
});

describe('generate：以原 JSON 为基底生成新策略', () => {
  it('覆盖单个字段，其余原样保留', () => {
    const gen = service.generate(envelope.data, {
      strategy: { strategyName: '二年级策略' },
    });
    const strategy = gen.policy.strategy as Record<string, unknown>;
    expect(strategy.strategyName).toBe('二年级策略');
    // 深合并：没被覆盖的兄弟字段必须还在
    expect(strategy.strategyId).toBe('st-1');
    expect(strategy.deviceShutdown).toBeTruthy();
    expect(gen.changed).toContain('strategy.strategyName');
  });

  it('自动换 randomNum（否则设备认为策略没变）', () => {
    const gen = service.generate(envelope.data, { strategy: { strategyName: 'x' } });
    expect(gen.policy.randomNum).not.toBe(envelope.data.randomNum);
    expect(gen.notes.some((n) => n.includes('randomNum'))).toBe(true);
  });

  it('bumpRandomNum=false 时不动变更戳', () => {
    const gen = service.generate(envelope.data, { strategy: { strategyName: 'x' } }, { bumpRandomNum: false });
    expect(gen.policy.randomNum).toBe(envelope.data.randomNum);
  });

  it('生成的 JSON 是完整信封，能被 parse 再吃回去（幂等）', () => {
    const gen = service.generate(envelope.data, { strategySoftware: [] });
    const again = service.parse(gen.json);
    expect(again.ok).toBe(true);
    expect(again.hadEnvelope).toBe(true);
    expect((again.policy.strategySoftware as unknown[]).length).toBe(0);
  });

  it('数组是整体替换，不是合并', () => {
    const gen = service.generate(envelope.data, {
      strategyComponents: [{ StrategyComponentId: 3001, appName: '钉钉', componentCode: '3001', state: '1' }],
    });
    const list = gen.policy.strategyComponents as Record<string, unknown>[];
    expect(list.length).toBe(1);
    expect(list[0].StrategyComponentId).toBe(3001);
  });
});

describe('diff：字段级差异', () => {
  it('只报真正变化的叶子', () => {
    const after = JSON.parse(JSON.stringify(envelope));
    after.data.strategy.strategyName = '改过的名字';
    after.data.strategySoftwareRule.defaultBrowser = 'com.other';
    const d = service.diff(JSON.stringify(envelope), JSON.stringify(after));
    const paths = d.changes.map((c) => c.path).sort();
    expect(paths).toEqual(['strategy.strategyName', 'strategySoftwareRule.defaultBrowser']);
  });

  it('相同文档零差异', () => {
    const d = service.diff(JSON.stringify(envelope), JSON.stringify(envelope));
    expect(d.changes.length).toBe(0);
  });
});

describe('组件码表', () => {
  it('23 个开关，id 与客户端 ComSwitch 一致', () => {
    expect(STRATEGY_COMPONENTS_CATALOG.length).toBe(23);
    const ids = STRATEGY_COMPONENTS_CATALOG.map((c) => c.id);
    expect(ids).toContain(1001);
    expect(ids).toContain(1011);
    expect(ids).toContain(2008);
    expect(ids).toContain(3004);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('appName 只能是客户端认的三个中文名', () => {
    const names = new Set(STRATEGY_COMPONENTS_CATALOG.map((c) => c.appName));
    expect([...names].sort()).toEqual(['QQ', '微信', '钉钉'].sort());
  });
});
