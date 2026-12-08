import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { Prisma, Rule, RuleGroup } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { normalizePath, normalizeRulePath } from '../common/path';
import { extOf } from './content-type';
import { AssetService } from './asset.service';
import { ManagedFileService } from './managed-file.service';
import { RuleGroupService } from './rule-group.service';
import { RulesService } from './rules.service';

/** 一键托管固定组名（PRD F1.11） */
export const HTML_HOST_GROUP_NAME = 'HTML托管';

export interface HostHtmlRequest {
  filename: string;
  base64: string;
  path: string;
  status?: number;
  overwrite?: boolean;
}

/** 路径白名单：托管路径不含 query/hash，禁止控制字符与 shell 元字符 */
const HOST_PATH_RE = /^[A-Za-z0-9._~:/-]+$/;

function bad(message: string): never {
  throw new BadRequestException({ status: 400, msg: message, data: null });
}

/**
 * 一键托管 HTML 编排：上传资产 → 建/取"HTML托管"组 → 建/覆盖路径规则 → 审计。
 *
 * 后端本身已支持 html/htm（AssetService 白名单 + content-type.ts 映射 text/html），
 * 这里只负责把"上传 + 建组 + 建规则"三步串起来，不重复实现文件落盘。
 */
@Injectable()
export class HostHtmlService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assets: AssetService,
    private readonly files: ManagedFileService,
    private readonly groups: RuleGroupService,
    private readonly rules: RulesService,
    private readonly audit: AuditService,
  ) {}

  async host(
    input: HostHtmlRequest,
    meta: { operator: string; sourceIp: string | null },
  ): Promise<Rule> {
    const ext = extOf(String(input.filename ?? ''));
    if (ext !== 'html' && ext !== 'htm') bad('托管 HTML 只支持 .html / .htm 文件');

    const targetPath = normalizePath(String(input.path ?? ''));
    if (!targetPath || targetPath.length > 200 || !HOST_PATH_RE.test(targetPath)) {
      bad('托管路径非法（只支持字母、数字、点、连字符、下划线、波浪线与斜杠，且不超过 200 字符）');
    }

    const rawStatus = Number(input.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : 200;

    // 1) 上传资产 + 落文件管理元数据
    const saved = await this.assets.save(input.filename, input.base64);
    await this.files.upsert({
      assetName: saved.name,
      originalName: input.filename,
      contentType: saved.contentType,
      size: saved.size,
      note: '一键托管 HTML 生成',
    });

    // 2) 建/取固定组（复用既有 RuleGroupService 的唯一性校验）
    let group: RuleGroup | null = await this.prisma.ruleGroup.findFirst({
      where: { name: HTML_HOST_GROUP_NAME },
    });
    if (!group) group = await this.groups.create(HTML_HOST_GROUP_NAME);

    // 3) 同路径冲突：未确认覆盖则 CONFLICT；确认覆盖则更新既有规则
    // v0.10.1：规则路径统一带前导斜杠，查重必须用归一化后的值，
    // 否则同路径二次托管会查不到已有规则、重复建一条
    const existing = await this.prisma.rule.findFirst({ where: { matchPath: normalizeRulePath(targetPath) } });
    let rule: Rule;
    if (existing) {
      if (!input.overwrite) {
        throw new ConflictException({
          status: 409,
          msg: `路径 /${targetPath} 已有规则，确认覆盖后重试`,
          data: { ruleId: existing.id },
        });
      }
      rule = await this.rules.update(existing.id, {
        action: 'mock',
        mockStatus: status,
        mockBody: null,
        responseFile: saved.name,
        responseFileType: saved.contentType,
        smartContentType: true,
        ruleGroupId: group.id,
        enabled: true,
      } as Prisma.RuleUpdateInput);
    } else {
      const agg = await this.prisma.rule.aggregate({
        where: { ruleGroupId: group.id },
        _max: { priority: true },
      });
      rule = await this.rules.create({
        name: `HTML托管 /${targetPath}`,
        enabled: true,
        priority: (agg._max.priority ?? 90) + 10,
        matchMethod: '*',
        matchPath: targetPath,
        action: 'mock',
        mockStatus: status,
        responseFile: saved.name,
        responseFileType: saved.contentType,
        smartContentType: true,
        ruleGroupId: group.id,
      } as Prisma.RuleCreateInput);
    }

    await this.audit.record({
      action: 'rule.hostHtml',
      ...meta,
      target: rule.id,
      detail: { path: targetPath, assetName: saved.name, ruleId: rule.id },
    });
    return rule;
  }
}
