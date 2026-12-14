import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export interface SessionFile {
  base: string;
  deviceKey: string;
  token: string;
  userId: string;
  loginAt: string;
  lastOkAt: string;
  /** 最近一次登录响应的原始 body（字符串，原样保存） */
  raw: string;
  /**
   * token 传递方式：登录时由 --token-in / --token-field 决定并写入会话，
   * 后续 status / logout / keepalive 一律沿用，避免「登录用 header、查询用 query」的不一致。
   * 旧会话文件缺这两个字段时按 query / token 兜底。
   */
  tokenIn?: 'query' | 'header' | 'none';
  tokenField?: string;
}

/** 会话里 token 传递方式的安全读取（兼容未记录该字段的旧会话）。 */
export function tokenTransport(s: SessionFile): { tokenIn: 'query' | 'header' | 'none'; tokenField: string } {
  return {
    tokenIn: s.tokenIn ?? 'query',
    tokenField: s.tokenField ?? 'token',
  };
}

export function loadSession(file: string): SessionFile {
  const text = readFileSync(path.resolve(file), 'utf8');
  const parsed = JSON.parse(text) as SessionFile;
  if (!parsed || typeof parsed.base !== 'string' || typeof parsed.deviceKey !== 'string') {
    throw new Error(`会话文件格式不正确: ${file}`);
  }
  return parsed;
}

export function saveSession(file: string, session: SessionFile): void {
  const abs = path.resolve(file);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, JSON.stringify(session, null, 2) + '\n', 'utf8');
}
