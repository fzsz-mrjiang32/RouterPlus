import { Controller, Post, UseGuards, Logger, HttpException, HttpCode } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppConfigService, resolveDataDir } from '../config/app-config.service';
import { VersionService } from '../version/version.service';
import { requestUpstream } from '../proxy/upstream-client';

/**
 * 生成 OTA 包装脚本。
 *
 * v0.7.6 安全改造（修复审计 H-1）：
 * - update.sh 不再落 /tmp 固定路径：先下载到数据目录私有子目录（ota/，0700），
 *   文件 mode 0600，通过 `bash <file>` 执行（无需可执行位，杜绝 symlink / TOCTOU）；
 * - update.sh 的 sha256 必须与已验签 manifest 中的值一致才执行；
 * - project.b64 的 sha256 通过环境变量 OTA_PROJECT_SHA256 传给 update.sh，
 *   由 update.sh 在解包前二次校验（信任链：内嵌公钥 → manifest 签名 → update.sh / project.b64 哈希）。
 *
 * manifest.json 格式（由更新源的 sign-release.mjs 生成）：
 *   {
 *     "version": "0.7.6",
 *     "generatedAt": "<ISO>",
 *     "files": { "update.sh": "<sha256hex>", "project.b64": "<sha256hex>" },
 *     "signature": "<base64(ed25519)>"
 *   }
 * 待签串（UTF-8）：`${version}\n${generatedAt}\n${updateShSha}\n${projectB64Sha}`
 */
export function buildOtaWrapperScript(
  updateShPath: string,
  logFile: string,
  projectSha: string,
  version: string,
  sourceUrl = '',
  shareCode = '',
): string {
  return `#!/bin/bash
set -euo pipefail
exec >>${logFile} 2>&1
echo "=== OTA $(date) version=${version} ==="
sleep 2

# project.b64 sha256 来自已验签 manifest，由 update.sh 在解包前校验
export OTA_PROJECT_SHA256='${projectSha}'
export OTA_EXPECTED_VERSION='${version}'
export OTA_SOURCE_URL='${sourceUrl}'
export OTA_SHARE_CODE='${shareCode}'
# 后台进程没有终端：关掉下载源交互，直接走「直连 → 镜像」自动切换
export OTA_INTERACTIVE='0'

bash '${updateShPath}'

echo "=== OTA 完成 $(date) ==="
`;
}

/** manifest.json 的形状 */
interface OtaManifest {
  version: string;
  generatedAt: string;
  files: Record<string, string>;
  signature: string;
}

/**
 * 内嵌的 OTA 签名公钥环（base64 SPKI DER，逗号分隔）；可用 OTA_SIGN_PUBKEY 覆盖（PEM 或 base64）。
 *
 * 第一把是 v0.7.x 起的历史密钥；第二把是 v0.9.7 起启用、由 scripts/ota-release.mjs
 * 生成的发布密钥。保留多把是为了让各版本实例都能验签——密钥轮换期间
 * 任何一把验过即通过，不会出现"换了密钥全体失联"。
 */
export const DEFAULT_OTA_SIGN_PUBKEY_B64 =
  'MCowBQYDK2VwAyEAro2arlRLmDl9coQlLlbEAe7n4O7PbS75ByxFnuCSUlg=,' +
  'MCowBQYDK2VwAyEAwW76yMhY/syZcNepd5lsaAlXNy+b39SjmheT33tH3QM=,' +
  // v0.11.1 起启用：与 scripts/ota-release.mjs 的发布密钥配对
  'MCowBQYDK2VwAyEAbY+WNAzNS/2TNFQnIDw7coo5wK59WZzZYsPErsLxLfI=';

/** 待签串：与更新源的 sign-release.mjs 逐字对齐 */
export function buildManifestStringToSign(m: Pick<OtaManifest, 'version' | 'generatedAt' | 'files'>): string {
  const updateSha = String(m.files?.['update.sh'] ?? '');
  const projectSha = String(m.files?.['project.b64'] ?? '');
  return `${m.version}\n${m.generatedAt}\n${updateSha}\n${projectSha}`;
}

/** ed25519 验签（signature 为 base64） */
export function verifyManifestSignature(m: OtaManifest, pubkeyInput: string): boolean {
  let keyPem = pubkeyInput.trim();
  if (!keyPem.includes('-----BEGIN')) {
    keyPem = `-----BEGIN PUBLIC KEY-----\n${keyPem}\n-----END PUBLIC KEY-----`;
  }
  const key = createPublicKey(keyPem);
  const sig = Buffer.from(m.signature, 'base64');
  return cryptoVerify(null, Buffer.from(buildManifestStringToSign(m), 'utf8'), key, sig);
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
      headers: { 'user-agent': 'cloudctl-ota' },
      body: null,
      timeoutMs: OTA_FETCH_TIMEOUT_MS,
      maxBytes,
    });
    if (up.status !== 200) {
      throw new Error(`下载失败: ${url} -> HTTP ${up.status}`);
    }
    return up.body.toString('utf8');
  }

  /** 触发后台 OTA 更新：验签 → 核对哈希 → 私有目录执行 */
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

    const enforce = process.env.OTA_ENFORCE_SIGNATURE !== '0';
    const base = source.baseUrl.replace(/\/+$/, '');
    const shareQs = source.shareCode ? `?sharecode=${encodeURIComponent(source.shareCode)}` : '';

    // 1) 拉取并验签 manifest
    let manifest: OtaManifest;
    try {
      manifest = JSON.parse(await this.fetchText(`${base}/manifest.json${shareQs}`, OTA_MANIFEST_MAX_BYTES)) as OtaManifest;
    } catch (e) {
      throw new HttpException({ status: 502, msg: `ota_manifest_failed: ${String(e instanceof Error ? e.message : e)}`, data: null }, 502);
    }
    if (!manifest?.version || !manifest.files || !manifest.signature) {
      throw new HttpException({ status: 502, msg: 'ota_manifest_invalid', data: null }, 502);
    }
    if (enforce) {
      // 支持多把公钥（逗号分隔）：换签名密钥时新旧实例都能验，避免"一换密钥全体失联"
      const pubkeys = (process.env.OTA_SIGN_PUBKEY || DEFAULT_OTA_SIGN_PUBKEY_B64)
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      let ok = false;
      for (const pubkey of pubkeys) {
        try {
          if (verifyManifestSignature(manifest, pubkey)) {
            ok = true;
            break;
          }
        } catch {
          /* 单把钥匙格式不对不影响其它钥匙 */
        }
      }
      if (!ok) {
        this.logger.error(`OTA manifest 验签失败（源: ${source.baseUrl}），拒绝更新`);
        throw new HttpException({ status: 502, msg: 'ota_signature_invalid', data: null }, 502);
      }
    } else {
      this.logger.warn('OTA_ENFORCE_SIGNATURE=0：跳过 manifest 验签（仅排障用，勿长期开启）');
    }

    const updateSha = String(manifest.files['update.sh'] ?? '');
    const projectSha = String(manifest.files['project.b64'] ?? '');
    if (!SHA256_RE.test(updateSha) || !SHA256_RE.test(projectSha)) {
      throw new HttpException({ status: 502, msg: 'ota_manifest_invalid_hashes', data: null }, 502);
    }

    // 2) 拉取 update.sh 并核对哈希（与已验签 manifest 对齐）。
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
    const logFile = '/var/log/cloudctl-ota.log';
    writeFileSync(scriptPath, updateSh, { mode: 0o600 });
    writeFileSync(
      wrapperPath,
      buildOtaWrapperScript(scriptPath, logFile, projectSha, manifest.version, source.baseUrl, source.shareCode),
      { mode: 0o600 },
    );

    // 4) detached + unref：systemctl restart 杀掉当前 Node 后子进程继续执行
    const child = spawn('bash', [wrapperPath], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, OTA_PROJECT_SHA256: projectSha, OTA_EXPECTED_VERSION: manifest.version },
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
