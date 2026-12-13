/**
 * OTA 预设源回归（v2.0.0-a5）：
 * 锁定为 GitHub 官方 + 国内加速站，全部指向官方仓库，且满足 isTrustedOtaSource 白名单。
 */
import { describe, expect, it } from 'vitest';
import { OTA_SOURCE_PRESETS, probeOtaSource } from '../src/ota/ota-sources';
import { isTrustedOtaSource } from '../src/config/app-config.service';

describe('OTA 权威源预设', () => {
  it('含 GitHub 官方 + 多个国内加速站', () => {
    expect(OTA_SOURCE_PRESETS.some((s) => s.id === 'github' && !s.accelerated)).toBe(true);
    expect(OTA_SOURCE_PRESETS.filter((s) => s.accelerated).length).toBeGreaterThan(0);
  });

  it('每个源都指向官方仓库且通过白名单校验（无源可被篡改指向别的仓库）', () => {
    for (const src of OTA_SOURCE_PRESETS) {
      expect(src.baseUrl.toLowerCase()).toContain('fzsz-mrjiang32/routerplus');
      expect(isTrustedOtaSource(src.baseUrl)).toBe(true);
    }
  });

  it('探测不可达源返回 latency=-1 / reachable=false（4s 超时内的失败路径）', async () => {
    // 127.0.0.1:1 必然连接失败；用预设结构克隆一个探测目标，避免打真实外网
    const result = await probeOtaSource({
      id: 'test',
      label: 'test',
      baseUrl: 'http://127.0.0.1:1/https://github.com/fzsz-mrjiang32/RouterPlus',
      accelerated: false,
    });
    expect(result.reachable).toBe(false);
    expect(result.latencyMs).toBe(-1);
  }, 10000);
});
