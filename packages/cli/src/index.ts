#!/usr/bin/env node
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { formRequest, type HttpResult } from './http';
import { buildDevice } from './device';
import { loadCrypto, type CryptoMode } from './crypto';
import { loadSession, saveSession, tokenTransport, type SessionFile } from './session';
import { PROTOCOL, EXIT, type Envelope } from './protocol';

/** 版本号与 package.json 同源，避免 CLI 显示的版本落后于发布版本。 */
function readVersion(): string {
  try {
    const here = __dirname;
    for (const rel of ['../package.json', '../../package.json']) {
      try {
        const pkg = JSON.parse(readFileSync(path.resolve(here, rel), 'utf8')) as { version?: string };
        if (pkg.version) return pkg.version;
      } catch {
        /* 继续找下一个候选 */
      }
    }
  } catch {
    /* 兜底走静态版本 */
  }
  return '0.0.0';
}

const program = new Command();
program
  .name('rpplus')
  .description('RouterPlus++ 客户端协议联调工具：设备登录 / 保活 / 状态查询 / 单点踢线')
  .version(readVersion());

function fail(code: number, message: string): never {
  process.stderr.write(message.endsWith('\n') ? message : message + '\n');
  process.exit(code);
}

function parseEnvelope(res: HttpResult): Envelope | null {
  try {
    return JSON.parse(res.text) as Envelope;
  } catch {
    return null;
  }
}

/** token 字段名未确认：按既定顺序探测，全部失败则打印原始 body（退出码 2） */
function pickToken(env: Envelope): string | null {
  const data = (env?.data ?? {}) as Record<string, unknown>;
  const candidates = [data.token, data.access_token, data.sessionId, (env as unknown as Record<string, unknown>).token];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c;
  }
  return null;
}

function pickUserId(env: Envelope): string {
  const data = (env?.data ?? {}) as Record<string, unknown>;
  const id = data.userId ?? data.user_id ?? data.id ?? data.uid;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
}

interface LoginOpts {
  base: string;
  deviceKey: string;
  jsonDevice?: string;
  extra?: string;
  crypto?: CryptoMode;
  save?: string;
  tokenIn?: 'query' | 'header' | 'none';
  tokenField?: string;
}

async function doLogin(opts: LoginOpts): Promise<SessionFile | null> {
  const device = buildDevice(opts.jsonDevice, opts.deviceKey);
  const extraRaw = opts.extra ? readFileSync(opts.extra, 'utf8') : '{}';
  const encrypt = loadCrypto(opts.crypto ?? 'plain');
  const extraInfo = encrypt(extraRaw);

  const form: Record<string, string> = {
    device_key: opts.deviceKey,
    jsonDevice: JSON.stringify(device),
    extraInfo,
  };

  const res = await formRequest({
    base: opts.base,
    path: PROTOCOL.deviceKeyLogin.path,
    form,
    timeoutMs: 25_000,
  });

  const env = parseEnvelope(res);
  if (!env) fail(EXIT.TOKEN_NOT_FOUND, `响应不是 JSON 信封，原始 body：\n${res.text}`);

  if (env!.status !== 200) {
    // 业务失败：原样透出服务端 msg，不伪造成功
    fail(EXIT.BUSINESS_FAILED, `[业务失败] status=${env!.status} msg=${env!.msg ?? ''}`);
  }

  const token = pickToken(env!);
  if (!token) {
    fail(EXIT.TOKEN_NOT_FOUND, `无法在登录响应中定位 token 字段，原始 body：\n${res.text}`);
  }

  const now = new Date().toISOString();
  const session: SessionFile = {
    base: opts.base,
    deviceKey: opts.deviceKey,
    token: token!,
    userId: pickUserId(env!),
    loginAt: now,
    lastOkAt: now,
    raw: res.text,
    tokenIn: opts.tokenIn ?? 'query',
    tokenField: opts.tokenField ?? 'token',
  };

  process.stdout.write(
    `[ok] 登录成功 userId=${session.userId || '(未知)'} token=${token!.slice(0, 6)}… ` +
      `（后续命令 token 传递方式：${session.tokenIn}/${session.tokenField}）\n`,
  );
  if (opts.save) {
    saveSession(opts.save, session);
    process.stdout.write(`[ok] 会话已写入 ${opts.save}\n`);
  }
  return session;
}

program
  .command('login')
  .requiredOption('--base <url>', '主服务器地址，如 https://s.boeyu.com')
  .requiredOption('--device-key <sn>', '设备 SN（device_key）')
  .option('--json-device <file>', '设备信息 JSON 文件（整文件覆盖模板）')
  .option('--extra <file>', 'extraInfo 原始 JSON 文件')
  .option('--crypto <mode>', 'plain | hook', 'plain')
  .option('--save <file>', '会话保存路径')
  .option('--token-in <where>', 'query | header | none', 'query')
  .option('--token-field <name>', 'token 参数名', 'token')
  .action(async (o) => {
    await doLogin({
      base: o.base,
      deviceKey: o.deviceKey,
      jsonDevice: o.jsonDevice,
      extra: o.extra,
      crypto: o.crypto,
      save: o.save,
      tokenIn: o.tokenIn,
      tokenField: o.tokenField,
    });
  });

program
  .command('status')
  .requiredOption('--session <file>', '会话文件')
  .action(async (o) => {
    const s = loadSession(o.session);
    const transport = tokenTransport(s);
    const res = await formRequest({
      base: s.base,
      path: PROTOCOL.userStatus.path,
      method: 'GET',
      token: s.token,
      tokenIn: transport.tokenIn,
      tokenField: transport.tokenField,
    });
    const env = parseEnvelope(res);
    if (!env) fail(EXIT.GENERIC, `非 JSON 响应：\n${res.text}`);
    process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    if (env!.status !== 200) process.exit(EXIT.BUSINESS_FAILED);
  });

program
  .command('logout')
  .requiredOption('--session <file>', '会话文件')
  .action(async (o) => {
    const s = loadSession(o.session);
    // 客户端"退出管控"前调用的口令校验接口；CLI 侧用它验证 token 是否仍被服务端接受。
    // 该接口按协议约定把 token 作为表单字段发送，不走 query/header 鉴权通道。
    const res = await formRequest({
      base: s.base,
      path: PROTOCOL.logoutControl.path,
      form: { token: s.token },
    });
    const env = parseEnvelope(res);
    if (!env) fail(EXIT.GENERIC, `非 JSON 响应：\n${res.text}`);
    process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    if (env!.status !== 200) process.exit(EXIT.BUSINESS_FAILED);
  });

program
  .command('keepalive')
  .requiredOption('--session <file>', '会话文件')
  .option('--interval <sec>', '轮询间隔（秒）', '60')
  .action(async (o) => {
    const s = loadSession(o.session);
    const transport = tokenTransport(s);
    const interval = Math.max(5, Number(o.interval) || 60) * 1000;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        const res = await formRequest({
          base: s.base,
          path: PROTOCOL.userStatus.path,
          method: 'GET',
          token: s.token,
          tokenIn: transport.tokenIn,
          tokenField: transport.tokenField,
        });
        const env = parseEnvelope(res);
        const ts = new Date().toLocaleTimeString();
        if (env?.status === 200) {
          s.lastOkAt = new Date().toISOString();
          saveSession(o.session, s);
          process.stdout.write(`[${ts}] ok status=200\n`);
        } else {
          process.stdout.write(`[${ts}] 服务端返回 status=${env?.status} msg=${env?.msg}\n`);
        }
      } catch (e) {
        process.stderr.write(`[keepalive] ${String(e)}\n`);
      }
    };
    process.on('SIGINT', () => {
      stopped = true;
      process.stdout.write('\n[keepalive] 已停止\n');
      process.exit(0);
    });
    await tick();
    setInterval(tick, interval);
  });

program
  .command('kick')
  .requiredOption('--base <url>', '主服务器地址')
  .requiredOption('--device-key <sn>', '同账号下另一台设备的 SN')
  .option('--json-device <file>', '设备信息 JSON 文件')
  .option('--extra <file>', 'extraInfo 原始 JSON 文件')
  .option('--crypto <mode>', 'plain | hook', 'plain')
  .option('--save <file>', '会话保存路径', './session.json')
  .option('--interval <sec>', '登录后保活间隔（秒）', '60')
  .option('--no-keepalive', '只登录，不保活')
  .description('以同账号另一台设备身份登录，触发服务端单点策略使旧设备掉线')
  .action(async (o) => {
    process.stdout.write(
      '[说明] kick 只是"以同账号另一台设备身份登录"，掉线由服务端单点策略触发，本工具不保证、也不伪造结果。\n',
    );
    const session = await doLogin({
      base: o.base,
      deviceKey: o.deviceKey,
      jsonDevice: o.jsonDevice,
      extra: o.extra,
      crypto: o.crypto,
      save: o.save,
    });
    if (!session) process.exit(EXIT.BUSINESS_FAILED);
    process.stdout.write('[ok] 登录请求已被服务端接受，若单点策略生效，原在线设备应退回未登录态。\n');
    if (o.keepalive === false) return;

    const transport = tokenTransport(session!);
    const interval = Math.max(5, Number(o.interval) || 60) * 1000;
    const tick = async () => {
      try {
        const res = await formRequest({
          base: session!.base,
          path: PROTOCOL.userStatus.path,
          method: 'GET',
          token: session!.token,
          tokenIn: transport.tokenIn,
          tokenField: transport.tokenField,
        });
        const env = parseEnvelope(res);
        process.stdout.write(`[keepalive] status=${env?.status} msg=${env?.msg}\n`);
      } catch (e) {
        process.stderr.write(`[keepalive] ${String(e)}\n`);
      }
    };
    await tick();
    setInterval(tick, interval);
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  // formRequest 网络重试耗尽后抛出的错误带固定前缀；其余多为本地文件/JSON/配置错误。
  // 区分退出码便于脚本调用方判断「重试网络」还是「修正本地输入」。
  const code = message.startsWith('网络请求连续失败') ? EXIT.NETWORK : EXIT.GENERIC;
  fail(code, `[fatal] ${message}`);
});
