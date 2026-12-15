import { Injectable, Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { resolveRepoPath } from '../common/paths';

export interface ProtocolEnvelope {
  status: number;
  msg: string;
  data: unknown;
}

export interface ProtocolPath {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  fields?: string[];
}

export interface ProtocolConfig {
  envelope: { success: ProtocolEnvelope; loginExpired: ProtocolEnvelope };
  paths: Record<string, ProtocolPath>;
  sessionEndpoints: string[];
  /** v0.11.1：登录态探测接口（getUserStatus）；status=101 视为登录失效 */
  statusEndpoint?: string;
  sensitiveKeys: string[];
  textualContentTypes: string[];
}

/**
 * 协议集中配置：所有路径 / 字段名 / 默认回包只从这里读。
 * 位置可用 PROTOCOL_CONFIG 覆盖，默认 packages/server/config/protocol.yaml。
 */
@Injectable()
export class ProtocolService {
  private readonly logger = new Logger(ProtocolService.name);
  private readonly config: ProtocolConfig;

  constructor() {
    const file = process.env.PROTOCOL_CONFIG ?? resolveRepoPath('config/protocol.yaml');
    this.config = yaml.load(readFileSync(file, 'utf8')) as ProtocolConfig;
    this.logger.log(`已加载协议配置: ${file}`);
  }

  get raw(): ProtocolConfig {
    return this.config;
  }

  get envelope(): ProtocolConfig['envelope'] {
    return this.config.envelope;
  }

  /** 默认成功信封的 JSON 文本 */
  successJson(): string {
    return JSON.stringify(this.config.envelope.success);
  }

  path(name: keyof ProtocolConfig['paths']): string {
    return this.config.paths[name].path;
  }

  /** v0.11.1：是否为登录态探测接口（getUserStatus） */
  isStatusEndpoint(normalizedPath: string): boolean {
    const target = this.config.statusEndpoint;
    if (!target) return false;
    return target.toLowerCase() === normalizedPath.toLowerCase().replace(/^\/+/, '');
  }

  isSessionEndpoint(normalizedPath: string): boolean {
    return this.config.sessionEndpoints.some((p) => p.toLowerCase() === normalizedPath.toLowerCase());
  }

  isTextualContentType(contentType: string): boolean {
    const ct = (contentType || '').toLowerCase();
    return this.config.textualContentTypes.some((k) => ct.includes(k));
  }
}
