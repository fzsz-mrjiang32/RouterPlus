import { describe, expect, it } from 'vitest';
import {
  generateNodeToken,
  hashNodeToken,
  isNodeTokenWellFormed,
  NODE_TOKEN_PREFIX,
  safeHashEquals,
} from '../src/cluster/token';

describe('集群节点 token', () => {
  it('生成的 token 形如 rpnode_ + 十六进制串，且格式合法', () => {
    const token = generateNodeToken();
    expect(token.startsWith(NODE_TOKEN_PREFIX)).toBe(true);
    expect(isNodeTokenWellFormed(token)).toBe(true);
  });

  it('哈希稳定：同一 token 多次哈希一致，不同 token 不同', () => {
    const a = generateNodeToken();
    expect(hashNodeToken(a)).toBe(hashNodeToken(a));
    expect(hashNodeToken(a)).not.toBe(hashNodeToken(generateNodeToken()));
  });

  it('哈希后不含 token 前缀或明文片段', () => {
    const token = generateNodeToken();
    const hash = hashNodeToken(token);
    expect(hash).not.toContain(NODE_TOKEN_PREFIX);
    expect(hash).not.toContain(token.slice(NODE_TOKEN_PREFIX.length, NODE_TOKEN_PREFIX.length + 10));
  });

  it('safeHashEquals 恒定时间比较：相同为真，任意不同为假', () => {
    const h = hashNodeToken(generateNodeToken());
    expect(safeHashEquals(h, h)).toBe(true);
    expect(safeHashEquals(h, h.slice(0, -1) + (h.endsWith('0') ? '1' : '0'))).toBe(false);
    expect(safeHashEquals(h, 'short')).toBe(false);
  });

  it('格式校验拒绝非法输入', () => {
    expect(isNodeTokenWellFormed('npk_abcdef')).toBe(false);
    expect(isNodeTokenWellFormed(`${NODE_TOKEN_PREFIX}xyz`)).toBe(false);
    expect(isNodeTokenWellFormed(`${NODE_TOKEN_PREFIX}  `)).toBe(false);
  });
});
