/**
 * 下载源交互与镜像回退（v0.9.9）的静态契约测试。
 *
 * 为什么用文本断言而不是跑脚本：update.sh / deploy.sh 会真的改部署目录、
 * 重启服务，在单测里跑不安全。这里只钉住"不能被改坏的约定"：
 *   1. 服务端 wrapper 必须显式 OTA_INTERACTIVE=0（否则日志重定向的进程会卡在读终端）；
 *   2. 两个脚本都必须支持 OTA_DOWNLOAD_HOST / OTA_MIRROR；
 *   3. 镜像地址必须过白名单校验后才拼进 curl（防止命令注入）；
 *   4. 镜像换源后仍要做 sha256 校验，不能因为换了源就跳过。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildOtaWrapperScript } from '../src/ota/ota.controller';

const repoRoot = path.resolve(__dirname, '../../..');
const updateSh = readFileSync(path.join(repoRoot, 'scripts/ota/update.sh'), 'utf8');
const deploySh = readFileSync(path.join(repoRoot, 'scripts/deploy.sh'), 'utf8');

describe('update.sh 下载源', () => {
  it('支持 OTA_MIRROR / OTA_DOWNLOAD_HOST / OTA_INTERACTIVE 三个开关', () => {
    expect(updateSh).toContain('OTA_MIRROR=');
    expect(updateSh).toContain('OTA_DOWNLOAD_HOST');
    expect(updateSh).toContain('OTA_INTERACTIVE');
    // 默认镜像列表必须包含 gh-proxy（国内最常用）
    expect(updateSh).toContain('https://gh-proxy.com/');
  });

  it('镜像地址进 curl 前过白名单，禁止 shell 元字符', () => {
    // 与 config 侧同一套字符集
    expect(updateSh).toMatch(/is_safe_url\(\)\s*\{[^}]*\^https\?:\/\/\[A-Za-z0-9\._~:\/-\]\+\$/s);
    expect(updateSh).toContain('is_safe_url "$custom"');
  });

  it('所有源失败时给出可操作的提示，而不是静默退出', () => {
    expect(updateSh).toContain('所有下载源都失败');
    expect(updateSh).toContain('OTA_DOWNLOAD_HOST=https://gh-proxy.com');
  });

  it('换了源仍必须过 sha256 校验（镜像不可信）', () => {
    const idx = updateSh.indexOf('换源重试');
    expect(idx).toBeGreaterThan(0);
    // 换源分支之后紧跟 sha256sum -c
    const tail = updateSh.slice(idx);
    expect(tail).toContain('sha256sum -c');
    expect(tail).toContain('拒绝解包');
  });

  it('旧客户端兼容路径也走选定的源，取不到再回退直连', () => {
    expect(updateSh).toContain('wrap_url "$HOST_PREFIX" "$BASE/manifest.json"');
    expect(updateSh).toContain('回退直连/自动镜像');
  });
});

describe('deploy.sh 下载源', () => {
  it('curl|bash 场景从 /dev/tty 提问，不吞脚本正文', () => {
    expect(deploySh).toContain('open_tty');
    expect(deploySh).toContain('<>/dev/tty');
    expect(deploySh).toContain('can_ask');
    // 必须有"没有终端就静默"的分支
    expect(deploySh).toContain('OTA_INTERACTIVE');
  });

  it('manifest 与 update-script 都走多源下载', () => {
    expect(deploySh).toContain('download_file "$WORK/manifest.json"');
    expect(deploySh).toContain('download_file "$WORK/update.sh"');
  });

  it('update-script 的资产名兼容 update.sh（v1.0.0 release 就叫这个名）', () => {
    // v1.0.0 的 release 只有 update.sh，写死 update-script 会让所有镜像 404
    expect(deploySh).toMatch(/UPDATE_ASSETS=\(update\.sh update-script\)/);
    expect(deploySh).toContain('"${UPDATE_ASSETS[@]}"');
  });

  it('把选定的源透传给 update.sh，避免大包二次超时', () => {
    expect(deploySh).toContain('OTA_DOWNLOAD_HOST="$DL_PREFIX"');
    expect(deploySh).toContain('OTA_INTERACTIVE=0');
  });
});

describe('服务端 wrapper 与交互开关', () => {
  it('wrapper 显式注入 OTA_INTERACTIVE=0（后台进程没有终端）', () => {
    const script = buildOtaWrapperScript('/data/ota/update-1.sh', '/var/log/rpplus-ota.log', 'a'.repeat(64), '0.9.9', 'https://x/y');
    expect(script).toContain("export OTA_INTERACTIVE='0'");
    expect(script).toContain("export OTA_SOURCE_URL='https://x/y'");
  });

  it('wrapper 不把分享码拼进 URL，避免 ?sharecode 被镜像二次编码', () => {
    const script = buildOtaWrapperScript('/data/ota/update-1.sh', '/var/log/x.log', 'a'.repeat(64), '0.9.9', 'https://x/y', 'ABC123');
    expect(script).toContain("export OTA_SHARE_CODE='ABC123'");
    expect(script).not.toContain('sharecode=ABC123');
  });
});
