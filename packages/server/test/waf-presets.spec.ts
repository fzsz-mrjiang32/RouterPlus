import { describe, expect, it } from 'vitest';
import {
  WAF_PRESETS,
  WAF_RULE_NOTE_PREFIX,
  buildConditionJson,
  buildRuleName,
  findPreset,
  isPatternUsable,
  presetNote,
  toConditionField,
  usablePatterns,
  type WafPreset,
} from '../src/rules/waf-presets';
import { isAllowedField, validateCondition } from '../src/common/rewrite/conditions';
import { safeRegExp } from '../src/common/rewrite/regex-guard';

/** 把 pattern 编译成可执行正则（与运行期 safeRegExp 同一入口） */
function compile(preset: WafPreset, index: number): RegExp {
  const pattern = preset.patterns[index];
  const re = safeRegExp(pattern.value, pattern.flags ?? 'i');
  expect(re, `预设 ${preset.key} 第 ${index + 1} 条正则无法编译`).not.toBeNull();
  return re as RegExp;
}

/** 该预设的全部正则只要有一条命中就算命中 */
function matchesAny(preset: WafPreset, text: string): boolean {
  return preset.patterns.some((pattern, index) => {
    const re = compile(preset, index);
    re.lastIndex = 0;
    return re.test(text);
  });
}

function preset(key: WafPreset['key']): WafPreset {
  const found = findPreset(key);
  if (!found) throw new Error(`缺少预设 ${key}`);
  return found;
}

describe('WAF 预设 - 结构与 DSL 兼容性', () => {
  it('四组预设齐全且 key 唯一', () => {
    const keys = WAF_PRESETS.map((p) => p.key);
    expect(keys).toEqual(['sqli', 'xss', 'traversal', 'exploit']);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('每条 pattern 都能映射到 DSL 白名单字段', () => {
    for (const item of WAF_PRESETS) {
      for (const pattern of item.patterns) {
        const field = toConditionField(pattern.field);
        expect(field, `${item.key} 的字段 ${pattern.field} 无可用映射`).not.toBeNull();
        expect(isAllowedField(field as string)).toBe(true);
      }
    }
  });

  it('生成的 condition 全部通过 validateCondition（否则运行期会 fail-open）', () => {
    for (const item of WAF_PRESETS) {
      for (const pattern of item.patterns) {
        const text = buildConditionJson(pattern);
        expect(text).not.toBeNull();
        const parsed = JSON.parse(text as string) as unknown;
        const checked = validateCondition(parsed);
        expect(checked.ok, `${item.key} 的 condition 非法`).toBe(true);
      }
    }
  });

  it('每组至少 2 条、至多 4 条可用模式', () => {
    for (const item of WAF_PRESETS) {
      const usable = usablePatterns(item);
      expect(usable.length).toBeGreaterThanOrEqual(2);
      expect(usable.length).toBeLessThanOrEqual(4);
    }
  });

  it('query 字段没有等价 DSL 写法，必须被跳过', () => {
    expect(toConditionField('query')).toBeNull();
    expect(
      buildConditionJson({ field: 'query', cmp: 'regex', value: 'foo' }),
    ).toBeNull();
    expect(isPatternUsable({ field: 'query', cmp: 'regex', value: 'foo' })).toBe(false);
  });

  it('规则名与 note 标记稳定', () => {
    const sqli = preset('sqli');
    expect(buildRuleName(sqli, 0)).toBe('[WAF] SQL 注入 #1');
    expect(presetNote('sqli')).toBe(`${WAF_RULE_NOTE_PREFIX}sqli`);
    expect(presetNote('sqli').startsWith(WAF_RULE_NOTE_PREFIX)).toBe(true);
  });
});

describe('WAF 预设 - 保守性（不误伤正常流量）', () => {
  const normalPaths = [
    'user/getUserStatus',
    'api/orders/2024/12',
    'assets/app.2f8c1.js',
    'product/detail.html',
    'search/result',
    'files/report-2024.pdf',
  ];

  const normalBodies = [
    '{"name":"O\'Brien","age":30}',
    '{"msg":"it\'s fine"}',
    '{"comment":"hello -- world"}',
    '{"path":"a/b/c"}',
    '{"html":"<p>普通段落</p>"}',
    'username=alice&password=Pa55word',
  ];

  it('正常路径不命中 SQL 注入 / 穿越 / 漏洞探测', () => {
    for (const item of [preset('sqli'), preset('traversal'), preset('exploit')]) {
      for (const path of normalPaths) {
        expect(matchesAny(item, path), `${item.key} 误伤正常路径 ${path}`).toBe(false);
      }
    }
  });

  it('正常请求体不命中 SQL 注入与 XSS', () => {
    for (const item of [preset('sqli'), preset('xss')]) {
      for (const body of normalBodies) {
        expect(matchesAny(item, body), `${item.key} 误伤正常请求体 ${body}`).toBe(false);
      }
    }
  });

  it('控制台自身前缀不被 /console/ 规则命中', () => {
    const exploit = preset('exploit');
    const consolePattern = exploit.patterns[1];
    const re = safeRegExp(consolePattern.value, consolePattern.flags ?? 'i') as RegExp;
    expect(re.test('/_console/graphql')).toBe(false);
    expect(re.test('/_console')).toBe(false);
    expect(re.test('/admin/console/index')).toBe(true);
  });

  it('攻击特征能被识别', () => {
    expect(matchesAny(preset('sqli'), "1' OR '1'='1' -- select union")).toBe(true);
    expect(matchesAny(preset('sqli'), 'select id from users')).toBe(true);
    expect(matchesAny(preset('xss'), '<script>alert(1)</script>')).toBe(true);
    expect(matchesAny(preset('xss'), '<img src=x onerror=alert(1)>')).toBe(true);
    expect(matchesAny(preset('traversal'), '../../etc/passwd')).toBe(true);
    expect(matchesAny(preset('exploit'), '/.git/config')).toBe(true);
    expect(matchesAny(preset('exploit'), '/.env')).toBe(true);
  });
});

/**
 * 运行期真实取值形态的回归测试（QA 补充）。
 *
 * 与上面两组测试的区别：上面直接把「带前导斜杠的路径」「理想化的正常请求体」
 * 喂给正则，和代理层实际拿到的值并不一致。这一组严格按运行期取值断言：
 * - 条件 DSL 的 `path` 字段来自 `normalizePath()`，**不带前导斜杠**；
 * - 正常业务请求体会同时出现撇号与英文单词，不能因此被当成注入。
 */
describe('WAF 预设 - 运行期取值形态', () => {
  it('path 字段无前导斜杠时，/etc/passwd 仍应被穿越预设拦截', () => {
    // 代理层传入的是 normalizePath('/etc/passwd') === 'etc/passwd'
    expect(matchesAny(preset('traversal'), 'etc/passwd')).toBe(true);
  });

  it('path 字段无前导斜杠时，actuator 探测仍应被漏洞预设拦截', () => {
    expect(matchesAny(preset('exploit'), 'actuator/health')).toBe(true);
  });

  it('含撇号与普通英文单词的正常请求体不应被 SQL 注入预设拦截', () => {
    const bodies = [
      '{"msg":"it\'s fine, update ok"}',
      '{"text":"don\'t delete this file"}',
      '{"note":"please insert a new row later"}',
    ];
    for (const body of bodies) {
      expect(matchesAny(preset('sqli'), body), `sqli 误伤正常请求体 ${body}`).toBe(false);
    }
  });

  it('路由路径不得因 /console/ 规则被误拦（含归一化后的真实形态）', () => {
    const exploit = preset('exploit');
    const consolePattern = exploit.patterns[1];
    const re = safeRegExp(consolePattern.value, consolePattern.flags ?? 'i') as RegExp;
    // 归一化后的真实取值：_console/graphql（无前导斜杠）
    for (const path of ['_console/graphql', '_console', '_console/settings']) {
      re.lastIndex = 0;
      expect(re.test(path), `控制台路径被误拦: ${path}`).toBe(false);
    }
    // 别人的 /admin/console/ 仍要拦
    for (const path of ['admin/console/index', 'foo/console/bar']) {
      re.lastIndex = 0;
      expect(re.test(path), `外部 console 路径未拦截: ${path}`).toBe(true);
    }
  });
});
