/**
 * v0.11.8：文档源改为 GitHub 上的 markdown（仓库 docs/ 目录），客户端拉取后渲染。
 *
 * - 单一来源：文档内容与仓库源码同源，改文档只需改 md，不再维护两份内嵌文本；
 * - 字体一致：统一走 marked + .markdown-body 样式，杜绝内联片段各自排版导致的大小不一；
 * - 可用性：raw.githubusercontent.com 直连失败时自动走 gh-proxy 镜像；
 *   全部失败时 fallback 到本地内嵌的 docs-content（离线也能看）。
 */
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { DOC_GROUPS, type DocGroup } from './docs-content';

export interface DocEntry {
  id: string;
  title: string;
  /** 仓库 docs/ 下的文件名 */
  file: string;
}

/** 左侧文档清单：与 GitHub 仓库 docs/ 目录一一对应 */
export const DOC_ENTRIES: DocEntry[] = [
  { id: 'deployment', title: '部署指南', file: 'deployment.md' },
  { id: 'start', title: '快速开始', file: 'client-protocol.md' },
  { id: 'strategy-schema', title: '策略结构', file: 'strategy-schema.md' },
  { id: 'strategy-v098', title: '策略 0.9.8', file: 'strategy-v0.9.8.md' },
  { id: 'api-keys', title: 'API 密钥', file: 'api-keys.md' },
  { id: 'ota-v099', title: 'OTA 0.9.9', file: 'ota-v0.9.9.md' },
];

const RAW_BASE = 'https://raw.githubusercontent.com/fzsz-mrjiang32/node-proxy-mitm/main/docs/';
const MIRROR_BASE = 'https://gh-proxy.com/https://raw.githubusercontent.com/fzsz-mrjiang32/node-proxy-mitm/main/docs/';

/** 拉取单个 md：直连优先，失败走镜像；都失败返回 null */
async function fetchMarkdown(file: string): Promise<string | null> {
  for (const base of [RAW_BASE, MIRROR_BASE]) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let res: Response;
      try {
        res = await fetch(base + encodeURIComponent(file), { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) continue;
      const text = await res.text();
      if (text.trim().length > 0) return text;
    } catch {
      // 换下一个源
    }
  }
  return null;
}

/** 本地内嵌内容拼成 markdown，作为离线 fallback */
function localFallback(id: string, groups: DocGroup[]): string {
  const g = groups.find((x) => x.id === id);
  if (!g) return '# 文档暂不可用\n\n离线内容中也没有找到该文档。';
  const parts: string[] = [`# ${g.title}`, ''];
  for (const s of g.sections) {
    parts.push(`## ${s.title}`, '');
    for (const p of s.paragraphs ?? []) parts.push(p, '');
    if (s.steps?.length) {
      s.steps.forEach((step, i) => parts.push(`${i + 1}. ${step}`));
      parts.push('');
    }
    if (s.table?.length) {
      parts.push('| 项 | 说明 |', '| --- | --- |');
      for (const row of s.table) parts.push(`| \`${row.key}\` | ${row.desc} |`);
      parts.push('');
    }
    if (s.code) parts.push('```', s.code, '```', '');
  }
  return parts.join('\n');
}

/** 获取并渲染文档：返回 { html, from }（from=github | local） */
export async function loadDocHtml(
  entry: DocEntry,
  locale: 'zh' | 'en',
): Promise<{ html: string; from: 'github' | 'local' }> {
  const md = await fetchMarkdown(entry.file);
  const source = md ?? localFallback(entry.id, DOC_GROUPS[locale]);
  // marked 渲染后统一 DOMPurify 消毒，禁止脚本/事件属性，文档来源不可信也安全
  const rawHtml = marked.parse(source, { async: false }) as string;
  const html = DOMPurify.sanitize(rawHtml, { USE_PROFILES: { html: true } });
  return { html, from: md === null ? 'local' : 'github' };
}

// 配置 marked：GFM 表格 + 换行友好
marked.setOptions({ gfm: true, breaks: false });
