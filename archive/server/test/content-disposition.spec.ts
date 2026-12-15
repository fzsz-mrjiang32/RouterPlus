import { describe, expect, it } from 'vitest';
import { contentDisposition } from '../src/common/content-disposition';

/** 模拟 Node setHeader 的 Latin-1 校验（真实 res.setHeader 对非 Latin-1 抛 ERR_INVALID_CHAR） */
function assertHeaderAcceptable(value: string): void {
  // eslint-disable-next-line no-control-regex
  expect(/[^\x00-\xff]/.test(value)).toBe(false);
}

describe('contentDisposition — 下载/预览 500 修复', () => {
  it('中文文件名"口令.html"生成可被 Node 接受的头（原 bug 触发点）', () => {
    const header = contentDisposition('口令.html');
    assertHeaderAcceptable(header);
    expect(header).toContain('attachment;');
    // ASCII 兜底名（"口令"两字 → 两个下划线）
    expect(header).toContain('filename="__.html"');
    // RFC 5987 UTF-8 编码，浏览器显示正确原名
    expect(header).toContain("filename*=UTF-8''%E5%8F%A3%E4%BB%A4.html");
  });

  it('inline=1 用 inline disposition', () => {
    expect(contentDisposition('口令.html', true)).toContain('inline;');
  });

  it('纯 ASCII 文件名保留原样', () => {
    const header = contentDisposition('report-2026.json');
    assertHeaderAcceptable(header);
    expect(header).toContain('filename="report-2026.json"');
    expect(header).toContain("filename*=UTF-8''report-2026.json");
  });

  it('剔除路径分隔符，只取 basename（兼容 Windows 反斜杠）', () => {
    expect(contentDisposition('/etc/passwd')).toContain('filename="passwd"');
    expect(contentDisposition('C:\\secret\\key.txt')).toContain('filename="key.txt"');
  });

  it('剔除 CRLF / 引号 / 反斜杠，杜绝响应头注入', () => {
    const header = contentDisposition('evil"\r\nX-Injected: 1.html');
    assertHeaderAcceptable(header);
    expect(header).not.toContain('\r');
    expect(header).not.toContain('\n');
    expect(header).not.toContain('X-Injected: 1');
    // 冒号/空格被替换为下划线，注入串不成形
    expect(header).toContain('filename="evil___X-Injected__1.html"');
    // filename 段里不应出现裸引号（除包裹的一对）
    expect(header.match(/"/g)?.length).toBe(2);
  });

  it('emoji 等非 BMP 字符也不破坏响应头', () => {
    const header = contentDisposition('报告📊.csv');
    assertHeaderAcceptable(header);
    expect(header).toContain('filename*=UTF-8\'\'%E6%8A%A5%E5%91%8A%F0%9F%93%8A.csv');
  });

  it('空文件名回退 download', () => {
    const header = contentDisposition('');
    expect(header).toContain('filename="download"');
  });
});
