import { describe, expect, it } from 'vitest';
import {
  mapDialogType,
  mapInputType,
  matchesPromptPattern,
  MessageBoxCanceled,
  toMessageOptions,
} from '../src/ui/feedback-core';

/**
 * ElMessage / ElMessageBox 兼容层的纯映射逻辑测试。
 * 覆盖 480 处调用依赖的关键语义：type 分派、取消错误、输入校验、选项转换、textarea 映射。
 */

describe('mapDialogType', () => {
  it('按 Element Plus type 分派到对应 Naive dialog 方法', () => {
    expect(mapDialogType('success')).toBe('success');
    expect(mapDialogType('error')).toBe('error');
    expect(mapDialogType('info')).toBe('info');
    expect(mapDialogType('warning')).toBe('warning');
  });

  it('未指定 type 时默认 warning（对齐 ElMessageBox 默认行为）', () => {
    expect(mapDialogType(undefined)).toBe('warning');
  });
});

describe('MessageBoxCanceled', () => {
  it('是 Error 子类且带可识别 name（调用方 catch {} 可吞掉）', () => {
    const e = new MessageBoxCanceled();
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('MessageBoxCanceled');
    expect(e.message).toContain('canceled');
  });
});

describe('toMessageOptions', () => {
  it('无选项时返回 undefined', () => {
    expect(toMessageOptions(undefined)).toBeUndefined();
  });

  it('把 showClose 映射为 Naive 的 closable', () => {
    expect(toMessageOptions({ showClose: true, duration: 3000 })).toEqual({
      duration: 3000,
      closable: true,
    });
  });
});

describe('matchesPromptPattern', () => {
  it('无 pattern 时恒通过（允许空值）', () => {
    expect(matchesPromptPattern('anything')).toBe(true);
    expect(matchesPromptPattern('')).toBe(true);
  });

  it('按 pattern 校验输入', () => {
    expect(matchesPromptPattern('include:g1', /^include:/)).toBe(true);
    expect(matchesPromptPattern('exclude:g1', /^include:/)).toBe(false);
  });

  it('带 g 标志的正则不因 lastIndex 污染连续校验', () => {
    const pattern = /^ok$/g;
    expect(matchesPromptPattern('ok', pattern)).toBe(true);
    expect(matchesPromptPattern('ok', pattern)).toBe(true);
  });

  it('全等词校验（StatsManageView 的清空确认词）', () => {
    const clearWord = 'CONFIRM';
    expect(matchesPromptPattern(clearWord, new RegExp(`^${clearWord}$`))).toBe(true);
    expect(matchesPromptPattern('confirm', new RegExp(`^${clearWord}$`))).toBe(false);
  });
});

describe('mapInputType', () => {
  it('textarea 映射为 textarea', () => {
    expect(mapInputType('textarea')).toBe('textarea');
  });

  it('text 或未指定映射为 text', () => {
    expect(mapInputType('text')).toBe('text');
    expect(mapInputType(undefined)).toBe('text');
  });
});
