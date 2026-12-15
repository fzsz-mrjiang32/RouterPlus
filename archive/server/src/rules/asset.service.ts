import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { AppConfigService, resolveDataDir } from '../config/app-config.service';
import { extOf, inferContentType } from './content-type';

/**
 * 规则响应文件资产（rule-assets 目录）。
 *
 * 安全约束：
 * - 文件名一律由服务端生成（cuid + ext），**绝不使用用户传入的名字**；
 * - 扩展名白名单 + 单文件 ≤ 2MB；
 * - 读取前用严格正则 + path.resolve 前缀校验，杜绝 ../../etc/passwd 这类目录逃逸。
 *
 * 只落磁盘、不落库；数据库里只存资产名（Rule.responseFile）。
 */

/** 允许上传的扩展名（与 content-type.ts 的映射表一致） */
export const ALLOWED_ASSET_EXT = new Set([
  'html',
  'htm',
  'json',
  'xml',
  'css',
  'js',
  'mjs',
  'txt',
  'csv',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'pdf',
  'woff2',
  'woff',
  'ttf',
  'wasm',
]);

/**
 * rule-assets 目录相对 DATA_DIR 的路径 —— 单一事实来源。
 *
 * ⚠️ OTA 永不触碰此目录：filesrv 侧打包排除（sign-release.mjs）与快照校验
 * （update.sh）必须与本常量对齐，禁止各自内联硬编码 'rule-assets' 路径。
 */
export const RULE_ASSETS_DIR_REL = 'data/rule-assets';

/** 单文件上限 2MB */
export const MAX_ASSET_BYTES = 2 * 1024 * 1024;
/** 资产名：服务端生成的 cuid（25 位）+ 扩展名，禁止任何路径分隔符 */
export const ASSET_NAME_RE = /^[a-z0-9]{20,40}\.[a-z0-9]{1,8}$/i;

/** 服务端生成的文件名：'c' + 24 位 base36，满足 ASSET_NAME_RE 的长度区间 */
export function generateAssetName(ext: string): string {
  const bytes = randomBytes(24);
  let out = 'c';
  for (const byte of bytes) out += (byte % 36).toString(36);
  return `${out}.${ext}`;
}

/** 去掉 data URL 前缀（前端常直接把 FileReader 结果丢过来） */
function stripDataUrl(base64: string): string {
  const text = typeof base64 === 'string' ? base64.trim() : '';
  const comma = text.indexOf(',');
  if (/^data:[^,]*;base64,/i.test(text) && comma > 0) return text.slice(comma + 1);
  return text;
}

@Injectable()
export class AssetService {
  private readonly logger = new Logger(AssetService.name);
  private readonly config: AppConfigService | null;

  constructor(@Optional() config?: AppConfigService) {
    // @Optional 注入失败时（单测 / 容器未初始化）退化为直接按 DATA_DIR 解析
    this.config = config && typeof config.dataDir === 'function' ? config : null;
  }

  /** rule-assets 根目录；首次访问时创建 */
  root(): string {
    const dataDir = this.config ? this.config.dataDir() : resolveDataDir();
    return path.join(dataDir, RULE_ASSETS_DIR_REL);
  }

  private ensureRoot(): string {
    const dir = this.root();
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * 保存一个资产。
   * @param filename 仅用于取扩展名，其余部分丢弃（绝不用用户文件名）
   * @param base64 文件内容（可带 data URL 前缀）
   * @param limitBytes 单文件上限（字节）；默认 2MB。文件管理上传（F11.3）传入
   *   AppConfig.maxUploadBytes，规则响应资产维持 2MB 不变。
   */
  async save(
    filename: string,
    base64: string,
    limitBytes: number = MAX_ASSET_BYTES,
  ): Promise<{ name: string; size: number; contentType: string }> {
    const ext = extOf(filename);
    if (!ext) {
      throw new BadRequestException({ status: 400, msg: 'filename 缺少扩展名', data: null });
    }
    if (!ALLOWED_ASSET_EXT.has(ext)) {
      throw new BadRequestException({ status: 400, msg: `不支持的扩展名: ${ext}`, data: null });
    }
    const payload = stripDataUrl(base64);
    if (!payload) {
      throw new BadRequestException({ status: 400, msg: 'base64 内容为空', data: null });
    }
    let buf: Buffer;
    try {
      buf = Buffer.from(payload, 'base64');
    } catch {
      throw new BadRequestException({ status: 400, msg: 'base64 解析失败', data: null });
    }
    if (buf.length === 0) {
      throw new BadRequestException({ status: 400, msg: 'base64 解析后为空', data: null });
    }
    const limit = Math.max(1, Math.trunc(Number(limitBytes) || MAX_ASSET_BYTES));
    if (buf.length > limit) {
      throw new BadRequestException({ status: 400, msg: `文件超过 ${limit} 字节`, data: null });
    }

    const name = generateAssetName(ext);
    const dir = this.ensureRoot();
    writeFileSync(path.join(dir, name), buf);
    return { name, size: buf.length, contentType: inferContentType(ext) };
  }

  /**
   * 资产名 → 绝对路径；非法名 / 逃逸尝试返回 null。
   * 只接受「cuid.ext」形状，且解析后必须仍在 rule-assets 目录内。
   */
  resolveAsset(name: string): string | null {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!ASSET_NAME_RE.test(clean)) return null;
    const root = path.resolve(this.root());
    const full = path.resolve(root, clean);
    if (full !== path.join(root, path.basename(clean))) return null;
    if (full !== root && !full.startsWith(root + path.sep)) return null;
    return full;
  }

  /** 读取资产；不存在 / 非法名返回 null（调用方降级到普通 mock） */
  read(name: string): Buffer | null {
    const full = this.resolveAsset(name);
    if (!full) {
      this.logger.warn(`资产名非法，已忽略: ${String(name)}`);
      return null;
    }
    try {
      return readFileSync(full);
    } catch {
      return null;
    }
  }

  /** 删除资产；不存在或非法名静默忽略 */
  remove(name: string): void {
    const full = this.resolveAsset(name);
    if (!full) return;
    try {
      unlinkSync(full);
    } catch {
      /* 已不存在，忽略 */
    }
  }
}
