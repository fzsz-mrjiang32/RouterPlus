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
