import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * 抓包转规则（加分项）
 *
 * 支持两种输入：
 *  1) mitmproxy 导出的 flows JSON（数组，元素含 request/response）
 *  2) 本项目 fixtures/*.json 的简化格式：
 *     [{ "method": "POST", "path": "user/user/getUserStatus", "status": 200,
 *        "contentType": "application/json", "respBody": "{...}" }]
 *
 * 输出：packages/server/seed/rules.json，供 `prisma db seed` 合并写入。
 */

export interface DraftRule {
  name: string;
  enabled: boolean;
  priority: number;
  matchMethod: string;
  matchPath: string;
  action: 'rewrite';
  rewritePatch: Record<string, unknown>;
  note: string;
}

export interface Flow {
  method: string;
  path: string;
  respBody: string;
  contentType: string;
}

function normalize(p: string): string {
  return p
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/+/, '')
    .split('?')[0];
}

function fromMitm(flow: Record<string, unknown>): Flow | null {
  const request = flow.request as Record<string, unknown> | undefined;
  const response = flow.response as Record<string, unknown> | undefined;
  if (!request || !response) return null;
  const headers = (response.headers ?? {}) as Record<string, string>;
  const contentType = headers['content-type'] ?? headers['Content-Type'] ?? '';
  let body = String(response.content ?? response.text ?? '');
  if (headers['content-encoding'] === 'base64') body = Buffer.from(body, 'base64').toString('utf8');
  return {
    method: String(request.method ?? 'GET').toUpperCase(),
    path: normalize(String(request.path ?? '')),
    respBody: body,
    contentType,
  };
}

function fromSimple(raw: Record<string, unknown>): Flow | null {
  if (!raw.path) return null;
  return {
    method: String(raw.method ?? 'GET').toUpperCase(),
    path: normalize(String(raw.path)),
    respBody: String(raw.respBody ?? raw.body ?? ''),
    contentType: String(raw.contentType ?? 'application/json'),
  };
}

function loadFlows(file: string): Flow[] {
  const json = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const arr = Array.isArray(json) ? json : [json];
  const flows: Flow[] = [];
  for (const item of arr) {
    const rec = item as Record<string, unknown>;
    const flow = rec.request ? fromMitm(rec) : fromSimple(rec);
    if (flow) flows.push(flow);
  }
  return flows;
}

function collectFiles(input: string): string[] {
  const st = statSync(input);
  if (st.isFile()) return [input];
  return readdirSync(input)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(input, f));
}

export function buildDrafts(flows: Flow[]): DraftRule[] {
  const byPath = new Map<string, { methods: Set<string>; samples: Array<Record<string, unknown>> }>();

  for (const flow of flows) {
    if (!flow.contentType.toLowerCase().includes('json')) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(flow.respBody) as Record<string, unknown>;
    } catch {
      continue;
    }
    const data = (parsed.data ?? {}) as Record<string, unknown>;
    const entry = byPath.get(flow.path) ?? { methods: new Set<string>(), samples: [] };
    entry.methods.add(flow.method);
    if (data && typeof data === 'object' && !Array.isArray(data)) entry.samples.push(data);
    byPath.set(flow.path, entry);
  }

  const drafts: DraftRule[] = [];
  let priority = 500;
  for (const [p, entry] of Array.from(byPath.entries())) {
    // 合并所有样本 data 的顶层字段，取第一个样本值作为草稿值
    const merged: Record<string, unknown> = {};
    for (const sample of entry.samples) {
      for (const [k, v] of Object.entries(sample)) {
        if (!(k in merged)) merged[k] = v;
      }
    }
    if (Object.keys(merged).length === 0) continue;

    drafts.push({
      name: `auto: ${p}`,
      enabled: false, // 草稿默认关闭，避免误伤真实流量
      priority: priority++,
      matchMethod: entry.methods.size === 1 ? Array.from(entry.methods)[0] : '*',
      matchPath: p,
      action: 'rewrite',
      rewritePatch: { data: merged },
      note: 'mitm2rules 生成，请人工确认后再启用',
    });
  }
  return drafts;
}

export function generateRules(files: string[]): DraftRule[] {
  const flows: Flow[] = [];
  for (const file of files) flows.push(...loadFlows(file));
  return buildDrafts(flows);
}

function main(): void {
  const [, , inputArg, outputArg] = process.argv;
  const input = path.resolve(inputArg ?? path.join(process.cwd(), '..', '..', 'fixtures'));
  const output = path.resolve(outputArg ?? path.join(process.cwd(), 'seed', 'rules.json'));

  const files = collectFiles(input);
  const drafts = generateRules(files);
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(drafts, null, 2) + '\n', 'utf8');
  process.stdout.write(`[mitm2rules] 读取 ${files.length} 个文件，生成 ${drafts.length} 条规则 -> ${output}\n`);
}

if (require.main === module) main();
