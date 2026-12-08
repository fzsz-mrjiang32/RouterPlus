/**
 * 策略编辑器 v0.9.8 修正的回归测试。
 *
 * 覆盖三处实测纠正（依据 云管控 3.192.0 APK 逆向，不是文档转述）：
 *   1. deviceInterfaceFlagList：72 项、语义是「允许清单」、空 = 全禁用；
 *   2. preferenceCustom：208 字段 JSON 文本，未知键/类型错必须报出来；
 *   3. strategyComponents.state：三态 0/1/2，2 不能被压成 1。
 *
 * 放置路径：packages/server/test/strategy-editor-fixes.spec.ts
 */

import { describe, expect, it } from 'vitest';
import {
  DEVICE_INTERFACE_SWITCHES,
  DEVICE_INTERFACE_GROUPS,
  DEVICE_INTERFACE_COUNT,
  DEVICE_INTERFACE_LABELS,
  auditDeviceInterfaceCatalog,
  parseDeviceInterfaceFlagList,
  serializeDeviceInterfaceFlagList,
  isDeviceInterfaceAllowed,
  expandDeviceInterfaceFlags,
  collapseDeviceInterfaceFlags,
} from '../src/strategy/device-interface';
import {
  PREFERENCE_GROUPS,
  PREFERENCE_FIELDS,
  PREFERENCE_FIELD_COUNT,
  PREFERENCE_NULLABLE_BOOL_FIELDS,
  auditPreferenceCatalog,
  parsePreferenceCustom,
  serializePreferenceCustom,
  expandPreferenceCustom,
  collapsePreferenceCustom,
} from '../src/strategy/preference-schema';
import {
  COMPONENT_CATALOG,
  COMPONENT_COUNT,
  auditComponentCatalog,
  parseComponentMode,
  parseComponentRecord,
  serializeComponentRecord,
  validateComponentRecord,
  componentsByApp,
} from '../src/strategy/component-switch';
import { normalizePolicy, validatePolicy } from '../src/strategy/strategy.service';

describe('deviceInterfaceFlagList（72 项设备接口）', () => {
  it('码表恰好 72 项，分组无重复无遗漏', () => {
    expect(DEVICE_INTERFACE_SWITCHES).toHaveLength(DEVICE_INTERFACE_COUNT);
    expect(DEVICE_INTERFACE_COUNT).toBe(72);
    expect(auditDeviceInterfaceCatalog()).toEqual([]);
  });

  it('id 是 1000..1071 连续区间', () => {
    expect(DEVICE_INTERFACE_SWITCHES[0].id).toBe(1000);
    expect(DEVICE_INTERFACE_SWITCHES[71].id).toBe(1071);
    expect(DEVICE_INTERFACE_LABELS[1000]).toBe('调试');
    expect(DEVICE_INTERFACE_LABELS[1071]).toBe('应用市场');
  });

  it('中文名来自客户端 SafeSwitch.names，不可改写', () => {
    expect(DEVICE_INTERFACE_LABELS[1004]).toBe('蓝牙');
    expect(DEVICE_INTERFACE_LABELS[1005]).toBe('相机');
    expect(DEVICE_INTERFACE_LABELS[1068]).toBe('星闪');
  });

  it('空串 / null → 全禁用（不是"不限制"）', () => {
    expect(parseDeviceInterfaceFlagList('')).toBeNull();
    expect(parseDeviceInterfaceFlagList(null)).toBeNull();
    expect(isDeviceInterfaceAllowed('', 1004)).toBe(false);
  });

  it('清单内 = 允许，清单外 = 禁用', () => {
    expect(isDeviceInterfaceAllowed('1004', 1004)).toBe(true);
    expect(isDeviceInterfaceAllowed('1004', 1005)).toBe(false);
  });

  it('非法项（越界/非数字/负数）被丢弃', () => {
    expect(Array.from(parseDeviceInterfaceFlagList('1004, abc, 9999, 999, -1, 1005')!)).toEqual([1004, 1005]);
  });

  it('序列化稳定：升序 + 去重', () => {
    expect(serializeDeviceInterfaceFlagList([1005, 1004, 1004, 9999])).toBe('1004,1005');
    expect(collapseDeviceInterfaceFlags([])).toBe('');
  });

  it('展开/收拢往返一致', () => {
    const expanded = expandDeviceInterfaceFlags('1004,1010');
    expect(expanded).toHaveLength(72);
    expect(expanded.filter((x) => x.allowed)).toHaveLength(2);
    expect(collapseDeviceInterfaceFlags(expanded.filter((x) => x.allowed).map((x) => x.id))).toBe('1004,1010');
  });

  it('每个分组至少一项，且分组 key 唯一', () => {
    const keys = new Set<string>();
    for (const g of DEVICE_INTERFACE_GROUPS) {
      expect(g.ids.length).toBeGreaterThan(0);
      expect(keys.has(g.key)).toBe(false);
      keys.add(g.key);
    }
  });
});

describe('preferenceCustom（208 字段总配置）', () => {
  it('字段总数 208、布尔 109、分组 11', () => {
    expect(PREFERENCE_FIELDS).toHaveLength(PREFERENCE_FIELD_COUNT);
    expect(PREFERENCE_FIELD_COUNT).toBe(208);
    expect(PREFERENCE_FIELDS.filter((f) => f.type === 'bool')).toHaveLength(109);
    expect(PREFERENCE_GROUPS).toHaveLength(11);
    expect(auditPreferenceCatalog()).toEqual([]);
  });

  it('可空布尔字段恰好 4 个（Boolean 包装类型）', () => {
    expect(PREFERENCE_NULLABLE_BOOL_FIELDS).toHaveLength(4);
    expect(Array.from(PREFERENCE_NULLABLE_BOOL_FIELDS).sort()).toEqual([
      'allowRepairTime',
      'disableNoInternetDialog',
      'powerSettings',
      'unavailableSsidRule',
    ]);
  });

  it('空串视为未配置（客户端走默认）', () => {
    const r = parsePreferenceCustom('');
    expect(r.empty).toBe(true);
    expect(r.value).toBeNull();
    expect(r.error).toBeNull();
  });

  it('JSON 语法错要报错，不能静默吞掉', () => {
    expect(parsePreferenceCustom('{bad').error).toBeTruthy();
    expect(parsePreferenceCustom('[1,2]').error).toBeTruthy();
    expect(parsePreferenceCustom('123').error).toBeTruthy();
  });

  it('未知字段被检出（写下去客户端会忽略且不报错）', () => {
    const r = parsePreferenceCustom(JSON.stringify({ appLock: true, fooBar: 1 }));
    expect(r.unknownKeys).toEqual(['fooBar']);
  });

  it('类型不符被检出', () => {
    const r = parsePreferenceCustom(JSON.stringify({ appLock: 'yes', densityDpi: '320' }));
    expect(r.typeMismatches.map((m) => m.key).sort()).toEqual(['appLock', 'densityDpi']);
  });

  it('可空布尔允许 null，普通布尔不允许', () => {
    expect(parsePreferenceCustom(JSON.stringify({ powerSettings: null })).typeMismatches).toEqual([]);
    expect(parsePreferenceCustom(JSON.stringify({ appLock: null })).typeMismatches).toHaveLength(1);
  });

  it('序列化键序稳定（便于 diff 与 randomNum 判定）', () => {
    const a = serializePreferenceCustom({ hideApps: 'x', appLock: true });
    const b = serializePreferenceCustom({ appLock: true, hideApps: 'x' });
    expect(a).toBe(b);
  });

  it('展开后未配置字段是 undefined，不是 false', () => {
    const expanded = expandPreferenceCustom(JSON.stringify({ appLock: true }));
    const all = expanded.flatMap((g) => g.fields);
    expect(all.find((f) => f.key === 'appLock')!.value).toBe(true);
    expect(all.find((f) => f.key === 'hideApps')!.value).toBeUndefined();
  });

  it('收拢时跳过 undefined，不把 208 个字段全写进去', () => {
    expect(collapsePreferenceCustom({ appLock: true, hideApps: undefined })).toBe('{"appLock":true}');
  });
});

describe('strategyComponents state 三态', () => {
  it('码表 23 项，自检通过', () => {
    expect(COMPONENT_CATALOG).toHaveLength(COMPONENT_COUNT);
    expect(COMPONENT_COUNT).toBe(23);
    expect(auditComponentCatalog()).toEqual([]);
  });

  it('1009 / 1011 标签已修正（不再是"购物"）', () => {
    expect(COMPONENT_CATALOG.find((c) => c.id === 1009)!.label).toBe('小程序（页面）');
    expect(COMPONENT_CATALOG.find((c) => c.id === 1011)!.label).toBe('小程序（入口）');
  });

  it('state=2 必须保留（旧实现会压成 1，静默扩大管控范围）', () => {
    expect(parseComponentMode('2')).toBe(2);
    expect(parseComponentMode(2)).toBe(2);
  });

  it('其余历史写法归一', () => {
    expect(parseComponentMode('1')).toBe(1);
    expect(parseComponentMode('true')).toBe(1);
    expect(parseComponentMode('0')).toBe(0);
    expect(parseComponentMode('false')).toBe(0);
    expect(parseComponentMode(undefined)).toBe(0);
    expect(parseComponentMode('abc')).toBe(0);
  });

  it('小写键名 strategyComponentId 可解析，写回一律 PascalCase', () => {
    const r = parseComponentRecord({
      strategyComponentId: 7,
      appName: '微信',
      componentCode: '1001, 1002 ,,1003',
      state: '2',
    })!;
    expect(r.StrategyComponentId).toBe(7);
    expect(r.componentCodes).toEqual([1001, 1002, 1003]);
    expect(serializeComponentRecord(r)).toMatchObject({ StrategyComponentId: 7, state: '2' });
  });

  it('非法 appName 整条丢弃（对齐客户端 getAppIdByAppName 返回 null）', () => {
    expect(parseComponentRecord({ StrategyComponentId: 1, appName: 'WeChat' })).toBeNull();
  });

  it('mode=2 但 componentCode 为空 → 报错（客户端会退化成"恢复全部"）', () => {
    const c = parseComponentRecord({ StrategyComponentId: 1, appName: '微信', componentCode: '', state: '2' })!;
    expect(validateComponentRecord(c)).toHaveLength(1);
  });

  it('mode=2 含跨应用组件码 → 报错', () => {
    const c = parseComponentRecord({ StrategyComponentId: 1, appName: '微信', componentCode: '1001,2001', state: '2' })!;
    expect(validateComponentRecord(c)).toHaveLength(1);
  });

  it('mode=1 带 componentCode → 提示（会被客户端忽略）', () => {
    const c = parseComponentRecord({ StrategyComponentId: 1, appName: 'QQ', componentCode: '2001', state: '1' })!;
    expect(validateComponentRecord(c)).toHaveLength(1);
  });

  it('按应用分组：微信 11 / QQ 8 / 钉钉 4', () => {
    const byApp = componentsByApp();
    expect(byApp.map((x) => x.appName)).toEqual(['微信', 'QQ', '钉钉']);
    expect(byApp[0].items).toHaveLength(11);
    expect(byApp[1].items).toHaveLength(8);
    expect(byApp[2].items).toHaveLength(4);
  });
});

describe('validatePolicy 新增规则', () => {
  it('空白名单告警（空 = 72 项全锁）', () => {
    const issues = validatePolicy({ strategyDeviceInterface: { deviceInterfaceFlagList: '' } });
    expect(issues.some((i) => i.path === 'strategyDeviceInterface.deviceInterfaceFlagList' && i.level === 'warn')).toBe(true);
  });

  it('越界接口 id 报错', () => {
    for (const bad of ['9999', '999', '0']) {
      const issues = validatePolicy({ strategyDeviceInterface: { deviceInterfaceFlagList: bad } });
      expect(issues.some((i) => i.path === 'strategyDeviceInterface.deviceInterfaceFlagList' && i.level === 'error')).toBe(true);
    }
  });

  it('合法白名单不报错', () => {
    const issues = validatePolicy({ strategyDeviceInterface: { deviceInterfaceFlagList: '1004,1005' } });
    expect(issues.some((i) => i.path.includes('deviceInterfaceFlagList'))).toBe(false);
  });

  it('preferenceCustom 语法错报 error', () => {
    const issues = validatePolicy({ strategySoftwareRule: { preferenceCustom: '{oops' } });
    expect(issues.some((i) => i.path === 'strategySoftwareRule.preferenceCustom' && i.level === 'error')).toBe(true);
  });

  it('preferenceCustom 未知字段报 warn', () => {
    const issues = validatePolicy({ strategySoftwareRule: { preferenceCustom: JSON.stringify({ appLockk: true }) } });
    expect(issues.some((i) => i.path.includes('preferenceCustom') && /未知字段/.test(i.message))).toBe(true);
  });

  it('preferenceCustom 类型不符报 error', () => {
    const issues = validatePolicy({ strategySoftwareRule: { preferenceCustom: JSON.stringify({ appLock: 'yes' }) } });
    expect(issues.some((i) => i.path.includes('preferenceCustom') && /类型不符/.test(i.message))).toBe(true);
  });

  it('合法 preferenceCustom 不报错', () => {
    const issues = validatePolicy({ strategySoftwareRule: { preferenceCustom: JSON.stringify({ appLock: true }) } });
    expect(issues.some((i) => i.path.includes('preferenceCustom'))).toBe(false);
  });
});

describe('normalizePolicy 保留 state 三态（回归 v0.9.7 事故）', () => {
  it('2 不被压成 1', () => {
    const out = normalizePolicy({
      strategyComponents: [
        { StrategyComponentId: 1, appName: '微信', componentCode: '1001,1002', state: '2' },
        { StrategyComponentId: 2, appName: 'QQ', componentCode: '', state: '1' },
        { StrategyComponentId: 3, appName: '钉钉', componentCode: '', state: '0' },
      ],
    });
    const comps = out.strategyComponents as Array<{ state: string }>;
    expect(comps[0].state).toBe('2');
    expect(comps[1].state).toBe('1');
    expect(comps[2].state).toBe('0');
  });

  it('数字 2 同样保留', () => {
    const out = normalizePolicy({ strategyComponents: [{ StrategyComponentId: 9, appName: '微信', state: 2 }] });
    expect((out.strategyComponents as Array<{ state: string }>)[0].state).toBe('2');
  });
});
