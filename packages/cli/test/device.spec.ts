import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDevice, DEVICE_DEFAULTS } from '../src/device';

function tmpJson(obj: unknown): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rpplus-cli-'));
  const file = path.join(dir, 'device.json');
  writeFileSync(file, JSON.stringify(obj), 'utf8');
  return file;
}

describe('buildDevice：设备信息组装', () => {
  it('无文件时返回占位默认值', () => {
    const d = buildDevice(undefined, undefined);
    expect(d.device_key).toBe(DEVICE_DEFAULTS.device_key);
    expect(d.model).toBe(DEVICE_DEFAULTS.model);
  });

  it('命令行 deviceKey 覆盖默认值与文件值', () => {
    const file = tmpJson({ device_key: 'FROM_FILE', model: 'CUSTOM_MODEL' });
    const d = buildDevice(file, 'FROM_CLI');
    expect(d.device_key).toBe('FROM_CLI');
    expect(d.model).toBe('CUSTOM_MODEL');
  });

  it('文件缺键时用默认值补齐', () => {
    const file = tmpJson({ model: 'ONLY_MODEL' });
    const d = buildDevice(file, undefined);
    expect(d.model).toBe('ONLY_MODEL');
    expect(d.wifi_mac).toBe(DEVICE_DEFAULTS.wifi_mac);
  });
});
