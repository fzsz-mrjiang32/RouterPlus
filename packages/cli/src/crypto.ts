import path from 'node:path';

export type CryptoMode = 'plain' | 'hook';
export type EncryptFn = (input: string) => string;

/**
 * crypto=plain：明文发送（联调 / 自建服务端默认）
 * crypto=hook ：从 CRYPTO_HOOK 指向的 CommonJS 模块加载 encrypt(str)，
 *               用于接被测 App 的 AES 实现。未配置则直接报错退出。
 */
export function loadCrypto(mode: CryptoMode): EncryptFn {
  if (mode === 'plain') return (s: string) => s;

  const hookPath = process.env.CRYPTO_HOOK;
  if (!hookPath) {
    throw new Error('crypto=hook 需要设置环境变量 CRYPTO_HOOK 指向实现 encrypt(str) 的 JS 模块');
  }
  const abs = path.resolve(hookPath);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require(abs) as { encrypt?: EncryptFn; default?: EncryptFn | { encrypt?: EncryptFn } };
  const fn =
    typeof mod === 'function'
      ? (mod as unknown as EncryptFn)
      : mod.encrypt ?? (typeof mod.default === 'function' ? mod.default : mod.default?.encrypt);

  if (typeof fn !== 'function') {
    throw new Error(`CRYPTO_HOOK 模块 ${abs} 未导出 encrypt(str) 函数`);
  }
  return fn as EncryptFn;
}
