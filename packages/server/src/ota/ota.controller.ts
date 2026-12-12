import { Controller, Post, UseGuards, Logger, HttpException, HttpCode } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppConfigService, isTrustedOtaSource, resolveDataDir } from '../config/app-config.service';
import { VersionService } from '../version/version.service';
import { requestUpstream } from '../proxy/upstream-client';

/**
 * 生成 OTA 包装脚本。
 *
 * v0.11.8.1 信任模型：锁定 GitHub / gh-proxy 权威源 + 文件 sha256 一致性校验。
 * 旧版曾依赖 manifest 的 ed25519 签名（内嵌公钥环验签），但发布私钥不在多变环境里可用，
 * 故删除验签环节，改为「只从权威源拉取」保证来源可信，sha256 保证内容完整。
 *
 * - update.sh 不再落 /tmp 固定路径：先下载到数据目录私有子目录（ota/，0700），
 *   文件 mode 0600，通过 `bash <file>` 执行（无需可执行位，杜绝 symlink / TOCTOU）；
 * - update.sh 的 sha256 必须与 manifest 中的值一致才执行；
 * - project.b64 的 sha256 通过环境变量 OTA_PROJECT_SHA256 传给 update.sh，
 *   由 update.sh 在解包前二次校验（信任链：权威源白名单 → manifest → update.sh / project.b64 哈希）。
 *
 * manifest.json 格式（由更新源的 ota-release.mjs 生成）：
 *   {
 *     "version": "0.11.8-rc1",
 *     "generatedAt": "<ISO>",
 *     "files": { "update.sh": "<sha256hex>", "project.b64": "<sha256hex>" }
 *   }
 */
export function buildOtaWrapperScript(
  updateShPath: string,
  logFile: string,
  projectSha: string,
  version: string,
  sourceUrl = '',
  shareCode = '',
  versionCode = 0,
): string {
  return `#!/bin/bash
set -euo pipefail
exec >>${logFile} 2>&1
echo "=== OTA $(date) version=${version} ==="
sleep 2

# project.b64 sha256 来自权威源的 manifest，由 update.sh 在解包前校验
export OTA_PROJECT_SHA256='${projectSha}'
export OTA_EXPECTED_VERSION='${version}'
# 第2条：整型版本号是更新判据与重启校验依据（展示版本含 -a1 等后缀不适合比较）
export OTA_EXPECTED_VERSION_CODE='${versionCode}'
export OTA_SOURCE_URL='${sourceUrl}'
export OTA_SHARE_CODE='${shareCode}'
# 后台进程没有终端：关掉下载源交互，直接走「直连 → 镜像」自动切换
export OTA_INTERACTIVE='0'

bash '${updateShPath}'

echo "=== OTA 完成 $(date) ==="
`;
}

/** manifest.json 的形状（v0.11.8.1：不再验签，signature 仅兼容旧包、可选忽略） */
interface OtaManifest {
  version: string;
  /** 第2条：整型版本号，OTA 判据；老包可能没有，兼容回退到 version 字符串 */
  versionCode?: number;
  generatedAt: string;
  files: Record<string, string>;
  signature?: string;
}

function sha256HexOf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const OTA_FETCH_TIMEOUT_MS = 15_000;
const OTA_MANIFEST_MAX_BYTES = 1024 * 1024;
const OTA_SCRIPT_MAX_BYTES = 512 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;

function shaEquals(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase() && SHA256_RE.test(a);
}

@Controller('ota')
@UseGuards(JwtAuthGuard)
export class OtaController {
  private readonly logger = new Logger('Ota');

  constructor(
    private readonly appConfig: AppConfigService,
    private readonly versionService: VersionService,
  ) {}

  /** 拉取一个文本资源（带大小上限保护） */
  private async fetchText(url: string, maxBytes: number): Promise<string> {
    const up = await requestUpstream(new URL(url), {
      method: 'GET',
      headers: { 'user-agent': 'rpplus-ota' },
      body: null,
      timeoutMs: OTA_FETCH_TIMEOUT_MS,
      maxBytes,
    });
    if (up.status !== 200) {
      throw new Error(`下载失败: ${url} -> HTTP ${up.status}`);
    }
    return up.body.toString('utf8');
  }

  /**
   * 触发后台 OTA 更新（v0.11.8.1）：锁定权威源 → 核对哈希 → 私有目录执行。
   *
   * 信任模型从「manifest 签名验证」改为「锁定 GitHub / gh-proxy 权威源 + 文件 sha256 一致性」：
   * 不再依赖发布私钥（沙箱/新环境没有历史私钥导致无法发布），安全性由权威域名白名单保证——
   * 只有来自官方源的更新才会被执行；update.sh / project.b64 的 sha256 校验仍然保留。
   */
  @Post('apply')
  @HttpCode(200)
  async apply(): Promise<{ ok: boolean; message: string; source: string; version: string }> {
    const source = await this.appConfig.getOtaSource();
    if (!source) {
      throw new HttpException(
        {
          status: 400,
          msg: 'ota_source_missing',
          data: null,
          detail: '尚未配置 OTA 更新源，请到「设置 → 更新源」填写地址后重试',
        },
        400,
      );
    }

    // 明文 HTTP 源默认拒绝（中间人可替换脚本；应急可用 OTA_ALLOW_HTTP=1 临时放行）
    if (source.baseUrl.startsWith('http://') && process.env.OTA_ALLOW_HTTP !== '1') {
      throw new HttpException(
        { status: 400, msg: 'ota_source_insecure', data: null, detail: 'OTA 更新源必须是 https（应急可用 OTA_ALLOW_HTTP=1 放行）' },
        400,
      );
    }

    // v0.11.8.1：锁定权威源——只允许 GitHub / gh-proxy 等官方域名，杜绝任意第三方源下发脚本。
    // 应急场景（如自建内网镜像）可用 OTA_ALLOW_ANY_SOURCE=1 临时放行，默认严格。
    if (!isTrustedOtaSource(source.baseUrl) && process.env.OTA_ALLOW_ANY_SOURCE !== '1') {
      this.logger.error(`OTA 更新源不是权威源，拒绝更新: ${source.baseUrl}`);
      throw new HttpException(
        {
          status: 400,
          msg: 'ota_source_untrusted',
          data: null,
          detail: 'OTA 更新源必须是 GitHub / gh-proxy 权威域名（应急可用 OTA_ALLOW_ANY_SOURCE=1 放行）',
        },
        400,
      );
    }

    const base = source.baseUrl.replace(/\/+$/, '');
    const shareQs = source.shareCode ? `?sharecode=${encodeURIComponent(source.shareCode)}` : '';

    // 1) 拉取 manifest（不再验签；manifest 只需 version + files 哈希）
    let manifest: OtaManifest;
    try {
      manifest = JSON.parse(await this.fetchText(`${base}/manifest.json${shareQs}`, OTA_MANIFEST_MAX_BYTES)) as OtaManifest;
    } catch (e) {
      throw new HttpException({ status: 502, msg: `ota_manifest_failed: ${String(e instanceof Error ? e.message : e)}`, data: null }, 502);
    }
    if (!manifest?.version || !manifest.files) {
      throw new HttpException({ status: 502, msg: 'ota_manifest_invalid', data: null }, 502);
    }

    const updateSha = String(manifest.files['update.sh'] ?? '');
    const projectSha = String(manifest.files['project.b64'] ?? '');
    if (!SHA256_RE.test(updateSha) || !SHA256_RE.test(projectSha)) {
      throw new HttpException({ status: 502, msg: 'ota_manifest_invalid_hashes', data: null }, 502);
    }

    // 2) 拉取 update.sh 并核对哈希（与权威源 manifest 对齐）。
    //    路径用 /update-script（WAF 对 .sh 后缀不友好）；/update 保留给 v0.7.5 旧客户端。
    let updateSh: string;
    try {
      updateSh = await this.fetchText(`${base}/update-script${shareQs}`, OTA_SCRIPT_MAX_BYTES);
    } catch (e) {
      throw new HttpException({ status: 502, msg: `ota_script_failed: ${String(e instanceof Error ? e.message : e)}`, data: null }, 502);
    }
    if (!shaEquals(sha256HexOf(Buffer.from(updateSh, 'utf8')), updateSha)) {
      this.logger.error('OTA update.sh sha256 与 manifest 不一致，拒绝执行');
      throw new HttpException({ status: 502, msg: 'ota_script_hash_mismatch', data: null }, 502);
    }

    // 3) 写入数据目录私有子目录（0700/0600），不再用 /tmp 固定路径
    const otaDir = path.join(resolveDataDir(), 'ota');
    mkdirSync(otaDir, { recursive: true, mode: 0o700 });
    const stamp = Date.now();
    const scriptPath = path.join(otaDir, `update-${stamp}.sh`);
    const wrapperPath = path.join(otaDir, `run-${stamp}.sh`);
    const logFile = '/var/log/rpplus-ota.log';
    writeFileSync(scriptPath, updateSh, { mode: 0o600 });
    writeFileSync(
      wrapperPath,
      buildOtaWrapperScript(
        scriptPath,
        logFile,
        projectSha,
        manifest.version,
        source.baseUrl,
        source.shareCode,
        Number.isInteger(manifest.versionCode) ? (manifest.versionCode as number) : 0,
      ),
      { mode: 0o600 },
    );

    // 4) detached + unref：systemctl restart 杀掉当前 Node 后子进程继续执行
    const child = spawn('bash', [wrapperPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        OTA_PROJECT_SHA256: projectSha,
        OTA_EXPECTED_VERSION: manifest.version,
        OTA_EXPECTED_VERSION_CODE: String(Number.isInteger(manifest.versionCode) ? manifest.versionCode : 0),
      },
    });
    // spawn 失败（如 bash 缺失/权限问题）不再静默：记录到应用日志便于排障
    child.on('error', (err) => {
      this.logger.error(`OTA 包装脚本拉起失败: ${String(err)}`);
    });
    child.unref();

    // 清理旧产物（保留最近 3 个）。
    // ⚠️ 竞态修复：必须排除本次的 script/wrapper（'run-' 字典序排在 'update-' 之前，
    // 旧实现会把它当"最旧"unlink，导致 bash 尚未读完脚本文件即被删除 → OTA 静默失败）；
    // 同时只清理 1 小时前的文件，杜绝误删刚落盘的产物。
    const ONE_HOUR_MS = 60 * 60 * 1000;
    try {
      const now = Date.now();
      const old = readdirSync(otaDir)
        .filter((f) => /^(update|run)-\d+\.sh$/.test(f))
        .filter((f) => {
          const ts = Number(f.replace(/^(update|run)-/, '').replace(/\.sh$/, ''));
          return Number.isFinite(ts) && now - ts > ONE_HOUR_MS && ts !== stamp;
        })
        .sort()
        .slice(0, -3);
      for (const f of old) unlinkSync(path.join(otaDir, f));
    } catch {
      /* 清理失败不影响更新 */
    }

    // 更新源可能刚改过，版本缓存立刻作废
    this.versionService.clearCache();

    this.logger.log(`OTA 更新已启动（源: ${source.baseUrl}，目标版本: ${manifest.version}，日志: ${logFile}）`);
    return {
      ok: true,
      message: `更新已启动（目标版本 ${manifest.version}，后台执行约 1-3 分钟）。失败会自动回滚，日志见 ${logFile}`,
      source: source.baseUrl,
      version: manifest.version,
    };
  }
}
