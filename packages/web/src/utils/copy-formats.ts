/**
 * 「复制为代码」四格式生成器（纯函数，无 DOM / 无副作用）。
 *
 * 参考 Chrome DevTools：cURL / Node fetch / JavaScript fetch / Python requests
 * 共用同一份「方法 + URL + 头 + 体」中间模型，避免四套解析逻辑。
 * 调用方负责按解锁态把隐私头的值替换成 <redacted>（见 redactHeaders）。
 */

/** 一条请求头（值与展示层同源，数组头已由调用方合并为逗号串） */
export interface CopyHeader {
  key: string;
  value: string;
}

/** 四格式共用的中间模型 */
export interface CopyRequest {
  method: string;
  url: string;
  headers: CopyHeader[];
  body: string | null;
}

/** Q10：本期固定的隐私头集合（大小写不敏感，不做用户自定义） */
export const PRIVATE_HEADER_KEYS: readonly string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-token',
  'x-auth-token',
];

/** 未解锁隐私字段进入复制内容时的占位符（Q4 / Q6） */
export const REDACTED = '<redacted>';

/** 浏览器传输过程自动生成的头，复制时省略（与现有 cURL 行为一致） */
const SKIP_HEADERS: readonly string[] = ['host', 'content-length', 'connection', 'accept-encoding'];

/** 判断某个头是否属于固定隐私集合 */
export function isPrivateHeader(key: string): boolean {
  const k = key.trim().toLowerCase();
  return PRIVATE_HEADER_KEYS.includes(k);
}

/**
 * 按解锁态生成复制用的头列表。
 * @param pairs 原始头键值对
 * @param unlockedKeys 用户已解锁（明文可见）的头名，大小写不敏感
 */
export function redactHeaders(pairs: readonly CopyHeader[], unlockedKeys: readonly string[] = []): CopyHeader[] {
  const unlocked = new Set(unlockedKeys.map((k) => k.trim().toLowerCase()));
  const out: CopyHeader[] = [];
  for (const h of pairs) {
    const key = h.key.trim();
    if (!key || SKIP_HEADERS.includes(key.toLowerCase())) continue;
    out.push({
      key,
      value: isPrivateHeader(key) && !unlocked.has(key.toLowerCase()) ? REDACTED : h.value,
    });
  }
  return out;
}

/** shell 单引号转义：' → '\'' */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** JSON.stringify 产出的双引号字符串在 JS 与 Python 中都是合法字面量 */
function jsLiteral(text: string): string {
  return JSON.stringify(text);
}

/** 去掉空体：只有非空字符串才进入代码 */
function bodyOf(req: CopyRequest): string {
  return typeof req.body === 'string' ? req.body : '';
}

/** cURL：多行反斜杠续行，可直接粘到终端 */
export function toCurl(req: CopyRequest): string {
  const lines: string[] = [`curl -X ${req.method} ${shellQuote(req.url)}`];
  for (const h of req.headers) {
    lines.push(`  -H ${shellQuote(`${h.key}: ${h.value}`)}`);
  }
  const body = bodyOf(req);
  if (body) lines.push(`  --data ${shellQuote(body)}`);
  return lines.join(' \\\n');
}

/** Node.js（18+ 内置 fetch）：顶层 await，打印状态与文本 */
export function toNodeFetch(req: CopyRequest): string {
  const lines: string[] = [`const response = await fetch(${jsLiteral(req.url)}, {`];
  lines.push(`  method: ${jsLiteral(req.method)},`);
  if (req.headers.length > 0) {
    lines.push('  headers: {');
    for (const h of req.headers) lines.push(`    ${jsLiteral(h.key)}: ${jsLiteral(h.value)},`);
    lines.push('  },');
  }
  const body = bodyOf(req);
  if (body) lines.push(`  body: ${jsLiteral(body)},`);
  lines.push('});');
  lines.push('console.log(response.status, await response.text());');
  return lines.join('\n');
}

/** 浏览器 JavaScript fetch：Promise 链，控制台可直接运行 */
export function toJsFetch(req: CopyRequest): string {
  const lines: string[] = [`fetch(${jsLiteral(req.url)}, {`];
  lines.push(`  method: ${jsLiteral(req.method)},`);
  if (req.headers.length > 0) {
    lines.push('  headers: {');
    for (const h of req.headers) lines.push(`    ${jsLiteral(h.key)}: ${jsLiteral(h.value)},`);
    lines.push('  },');
  }
  const body = bodyOf(req);
  if (body) lines.push(`  body: ${jsLiteral(body)},`);
  lines.push('})');
  lines.push('  .then((r) => r.text().then((text) => console.log(r.status, text)));');
  return lines.join('\n');
}

/** Python requests：完整可运行脚本，body 以 UTF-8 字节发送 */
export function toPythonRequests(req: CopyRequest): string {
  const lines: string[] = ['import requests', '', `url = ${jsLiteral(req.url)}`];
  lines.push('headers = {');
  for (const h of req.headers) lines.push(`    ${jsLiteral(h.key)}: ${jsLiteral(h.value)},`);
  lines.push('}');
  const body = bodyOf(req);
  if (body) {
    lines.push('');
    lines.push(`data = ${jsLiteral(body)}.encode('utf-8')`);
    lines.push(`response = requests.request(${jsLiteral(req.method)}, url, headers=headers, data=data)`);
  } else {
    lines.push(`response = requests.request(${jsLiteral(req.method)}, url, headers=headers)`);
  }
  lines.push('print(response.status_code, response.text)');
  return lines.join('\n');
}

/** 下拉菜单四项（labelKey 交给 i18n 的 t() 翻译） */
export type CopyFormatKey = 'curl' | 'node-fetch' | 'js-fetch' | 'python-requests';

export interface CopyFormatDef {
  key: CopyFormatKey;
  labelKey: string;
  generate: (req: CopyRequest) => string;
}

export const COPY_FORMATS: readonly CopyFormatDef[] = [
  { key: 'curl', labelKey: 'copy.curl', generate: toCurl },
  { key: 'node-fetch', labelKey: 'copy.nodeFetch', generate: toNodeFetch },
  { key: 'js-fetch', labelKey: 'copy.jsFetch', generate: toJsFetch },
  { key: 'python-requests', labelKey: 'copy.pythonRequests', generate: toPythonRequests },
];

/** 按 key 生成代码；未知 key 回落到 cURL，保证菜单扩展时不会生成空串 */
export function generateCopy(format: CopyFormatKey, req: CopyRequest): string {
  const def = COPY_FORMATS.find((f) => f.key === format) ?? COPY_FORMATS[0];
  return def.generate(req);
}
