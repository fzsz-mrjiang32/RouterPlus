import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * jsonDevice 真实字段名（来自客户端抓包/逆向），不可改名、不可增删语义。
 * 缺省值只是占位，服务端可能因占位值与真实设备不符而拒绝，README 已注明。
 */
export const DEVICE_DEFAULTS: Record<string, string> = {
  device_key: 'SN0000000000',
  wifi_mac: '02:00:00:00:00:00',
  manufacturer: 'HONOR',
  brand: 'HONOR',
  model: 'HEY-W09',
  os_version: '12',
  sdk: '31',
  screen: '1200x2000',
  density: '320',
  storage_total: '128',
  storage_used: '32',
  battery: '80',
  imei: '',
  android_id: '0000000000000000',
  serial: 'SN0000000000',
  cpu: 'Octa-core',
  ram: '6',
};

/**
 * 整文件覆盖：给了 --json-device 就以文件内容为准（缺的键用占位值补齐），
 * 之后用 --device-key 再覆盖 device_key，保证命令行 SN 一定生效。
 */
export function buildDevice(file: string | undefined, deviceKey: string | undefined): Record<string, unknown> {
  let device: Record<string, unknown> = { ...DEVICE_DEFAULTS };
  if (file) {
    const raw = readFileSync(path.resolve(file), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    device = { ...device, ...parsed };
  }
  if (deviceKey) device.device_key = deviceKey;
  return device;
}

export interface DeviceLike {
  device_key?: string;
  model?: string;
}
