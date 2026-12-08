/**
 * 轻量语法高亮（手机端编辑器/查看器平替用）。
 *
 * Monaco 在触屏上光标与软键盘体验很差，移动端降级为原生 textarea/<pre>，
 * 但不能连语法高亮一起丢掉——这里用单遍正则扫描生成带色 span，
 * 输入一律先转义再拼 HTML，杜绝注入。与 Monaco 主题色板保持同一色系。
 */

function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

/** JSON：字符串（键/值）、字面量、数字；键后跟冒号用键色，其余用字符串色 */
const JSON_TOKEN_RE = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

function highlightJson(src: string): string {
  let out = '';
  let last = 0;
  const re = new RegExp(JSON_TOKEN_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out += escapeHtml(src.slice(last, m.index));
    if (m[1] !== undefined) {
      out +=
        m[2] !== undefined
          ? `<span class="hl-key">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`
          : `<span class="hl-str">${escapeHtml(m[1])}</span>`;
    } else if (m[3] !== undefined) {
      out += `<span class="hl-lit">${m[3]}</span>`;
    } else if (m[4] !== undefined) {
      out += `<span class="hl-num">${m[4]}</span>`;
    }
    last = re.lastIndex;
  }
  out += escapeHtml(src.slice(last));
  return out;
}

/** HTML / XML：标签名、属性引号串、闭合符；其余文本原样转义 */
const MARKUP_TOKEN_RE = /(<\/?[a-zA-Z][\w:.-]*)|("[^"\n]*"|'[^'\n]*')|(\/?>)/g;

function highlightMarkup(src: string): string {
  let out = '';
  let last = 0;
  const re = new RegExp(MARKUP_TOKEN_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out += escapeHtml(src.slice(last, m.index));
    if (m[1] !== undefined) {
      out += `<span class="hl-tag">${escapeHtml(m[1])}</span>`;
    } else if (m[2] !== undefined) {
      out += `<span class="hl-str">${escapeHtml(m[2])}</span>`;
    } else if (m[3] !== undefined) {
      out += `<span class="hl-tag">${escapeHtml(m[3])}</span>`;
    }
    last = re.lastIndex;
  }
  out += escapeHtml(src.slice(last));
  return out;
}

/**
 * 生成高亮 HTML。language: 'json' | 'html' | 'xml' | 其他（纯文本）。
 * 返回值只包含受控 span 与转义文本，可直接 v-html。
 */
export function highlightCode(src: string, language?: string): string {
  const lang = (language || '').toLowerCase();
  if (lang === 'json') return highlightJson(src);
  if (lang === 'html' || lang === 'xml') return highlightMarkup(src);
  return escapeHtml(src);
}
