import type { PrismaClient } from '@prisma/client';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { resolveRepoPath, tryResolveRepoPath } from '../common/paths';
import { normalizeRulePath } from '../common/path';
import { DEVICE_INTERFACE_ID_MAX, DEVICE_INTERFACE_ID_MIN, serializeDeviceInterfaceFlagList } from '../strategy/device-interface';

interface ProtocolYaml {
  envelope: { success: { status: number; msg: string; data: unknown } };
  paths: Record<string, { method: string; path: string; fields?: string[] }>;
}

export interface PresetRule {
  name: string;
  priority: number;
  matchMethod: string;
  matchPath: string;
  action: string;
  enabled: boolean;
  mockStatus?: number | null;
  mockBody?: string | null;
  rewriteJsonPatch?: string | null;
  rewriteReqBody?: string | null;
  note?: string;
}

/** 预置规则：路径全部取自 config/protocol.yaml，不在代码里写死协议常量 */
export function buildPresetRules(): PresetRule[] {
  const protocol = yaml.load(readFileSync(resolveRepoPath('config/protocol.yaml'), 'utf8')) as ProtocolYaml;
  const success = protocol.envelope.success;

  return [
    {
      name: '退出管控口令校验（恒放行）',
      priority: 10,
      matchMethod: 'POST',
      matchPath: protocol.paths.logoutControl.path,
      action: 'mock',
      enabled: true,
      mockStatus: 200,
      mockBody: JSON.stringify(success),
      note: '核心改写：客户端只要收到 status=200 即放行退出管控流程',
    },
    {
      name: '退出管控上报（透传）',
      priority: 20,
      matchMethod: 'POST',
      matchPath: protocol.paths.changeManageState.path,
      action: 'passthrough',
      enabled: true,
      note: '选择透传而非 mock：上游仍能记录 manage_state=false，便于事后审计；若希望完全静默可改为 mock',
    },
    {
      name: '证书公钥下发（透传）',
      priority: 30,
      matchMethod: 'GET',
      matchPath: protocol.paths.certificateSignature.path,
      action: 'passthrough',
      enabled: true,
      note: '证书相关请求一律原样透传，不做改写',
    },
    {
      name: '设备密钥登录（透传）',
      priority: 40,
      matchMethod: 'POST',
      matchPath: protocol.paths.deviceKeyLogin.path,
      action: 'passthrough',
      enabled: true,
      note: '登录请求体保持原样，服务端到服务端正常 TLS',
    },
    // ---------- 参考项目移植规则 ----------
    {
      name: '日志置空',
      priority: 50,
      matchMethod: '*',
      matchPath: 'boeyuLog*',
      action: 'mock',
      enabled: false,
      mockStatus: 200,
      mockBody: JSON.stringify(success),
      note: '匹配 /boeyuLog/* 日志上报路径，返回空 JSON。不会误伤业务接口',
    },
    {
      name: '管控状态更新（请求体置空）',
      priority: 60,
      matchMethod: 'POST',
      matchPath: 'user/updateControlState',
      action: 'rewrite',
      enabled: false,
      rewriteReqBody: '',
      note: '转发前将请求体置空，上游收到空 body',
    },
    {
      name: '重置策略（请求体改写）',
      priority: 70,
      matchMethod: 'POST',
      matchPath: 'user/user/getUserStrategy',
      action: 'rewrite',
      enabled: false,
      rewriteReqBody: 'randomNum=1',
      note: '转发前将请求体改为 randomNum=1',
    },
    {
      name: '开网（networkMode=2）',
      priority: 80,
      matchMethod: 'POST',
      matchPath: 'user/user/getUserStrategy',
      action: 'rewrite',
      enabled: false,
      rewriteJsonPatch: JSON.stringify({ 'data.strategySoftwareRule.networkMode': 2 }),
      note: '透传后改写策略 JSON：networkMode 改为 2（全局网络连接）',
    },
    {
      name: '全功能（白名单 1000-1071）',
      priority: 90,
      matchMethod: 'POST',
      matchPath: 'user/user/getUserStrategy',
      action: 'rewrite',
      enabled: false,
      rewriteJsonPatch: JSON.stringify({
        'data.strategyDeviceInterface.deviceInterfaceFlagList': serializeDeviceInterfaceFlagList(
          Array.from({ length: DEVICE_INTERFACE_ID_MAX - DEVICE_INTERFACE_ID_MIN + 1 }, (_, i) => DEVICE_INTERFACE_ID_MIN + i),
        ),
      }),
      note: '透传后覆写 flagList 为真实 1000-1071 共 72 项全放行',
    },
    {
      name: '蓝牙连接（追加 flag 1004）',
      priority: 100,
      matchMethod: 'POST',
      matchPath: 'user/user/getUserStrategy',
      action: 'rewrite',
      enabled: false,
      rewriteJsonPatch: JSON.stringify({ 'data.strategyDeviceInterface.deviceInterfaceFlagList+': '1004' }),
      note: '透传后在 flagList 追加 1004（蓝牙），去重',
    },
    {
      name: '允许全部应用安装（白名单追加通配符）',
      priority: 110,
      matchMethod: 'POST',
      matchPath: 'user/user/getUserStrategy',
      action: 'rewrite',
      enabled: false,
      rewriteJsonPatch: JSON.stringify({
        'data.strategySoftwareWhiteList+': [
          { name: 'all', whiteList: '*', packageName: '*', logo: 'software/25101483F2BPM5AW.png', isWhole: 0, whiteId: '26031664FYXAFDGR' },
        ],
      }),
      note: '透传后在白名单数组追加通配符规则（允许安装全部应用）',
    },
    {
      name: '设备定义参数置空',
      priority: 120,
      matchMethod: 'POST',
      matchPath: 'user/user/getUserStrategy',
      action: 'rewrite',
      enabled: false,
      rewriteJsonPatch: JSON.stringify({ 'data.preferenceCustom': null }),
      note: '透传后将 preferenceCustom 置为 null',
    },
    {
      name: '兜底（全透传）',
      priority: 9999,
      matchMethod: '*',
      matchPath: '*',
      action: 'passthrough',
      enabled: true,
      note: '最低优先级兜底：未命中其他规则时原样透传。待搞到公钥后可改为 rewrite {status:200} 强制放行',
    },
  ];
}

function readDraftRules(): Array<Record<string, unknown>> {
  const file = tryResolveRepoPath('seed/rules.json');
  if (!file) return [];
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>>;
  } catch {
    return [];
  }
}

async function ensureConfig(prisma: PrismaClient): Promise<void> {
  await prisma.appConfig.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      id: 'singleton',
      upstreamBase: process.env.UPSTREAM_BASE ?? 'https://s.boeyu.com',
      loginExpiredStatus:
        process.env.LOGIN_EXPIRED_STATUS && process.env.LOGIN_EXPIRED_STATUS.trim() !== ''
          ? Number(process.env.LOGIN_EXPIRED_STATUS)
          : null,
      loginExpiredMessage: process.env.LOGIN_EXPIRED_MESSAGE ?? '登录失效，请重新登录',
      consolePath: process.env.CONSOLE_PATH ?? '/_console',
      consoleEnabled: process.env.CONSOLE_ENABLED !== '0',
      consolePort: Number(process.env.CONSOLE_PORT ?? 0) || 0,
      defaultProxy: process.env.DEFAULT_PROXY !== '0',
      theme: 'light',
    },
  });
}

/** 首次启动：建一个 boeyu 身份模块 + 主端口兜底站点 */
async function ensureDefaultSite(prisma: PrismaClient): Promise<void> {
  const count = await prisma.site.count();
  if (count > 0) return;

  const upstream = process.env.UPSTREAM_BASE ?? 'https://s.boeyu.com';
  let host = 's.boeyu.com';
  let port = 443;
  let scheme = 'https';
  try {
    const u = new URL(upstream);
    host = u.hostname;
    scheme = u.protocol.replace(':', '') || 'https';
    port = Number(u.port) || (scheme === 'https' ? 443 : 80);
  } catch {
    /* 用默认值 */
  }

  const mod = await prisma.identityModule.create({
    data: {
      name: 'boeyu 协议解析',
      kind: 'boeyu',
      config: '{}',
      enabled: true,
      note: '从登录 / 策略响应中绑定用户名与 deviceKey',
    },
  });

  await prisma.site.create({
    data: {
      name: '默认站点（boeyu 管控）',
      enabled: true,
      listenPort: Number(process.env.PORT ?? process.env.HTTP_PORT ?? 8080),
      serverNames: '',
      tls: false,
      targetScheme: scheme,
      targetHost: host,
      targetPort: port,
      targetPath: '',
      preserveHost: false,
      identityModuleId: mod.id,
      extraHeaders: '{}',
      isConsole: true,
      orderNo: 1,
      note: '主端口兜底站点：未匹配其它域名的请求转发到该上游',
    },
  });
}

/**
 * 启动时调用：库为空才写预置数据，绝不覆盖用户改过的规则。
 * 返回是否真的写入，便于启动日志说明。
 */
export async function ensureSeed(prisma: PrismaClient): Promise<{ seeded: boolean; rules: number }> {
  await ensureConfig(prisma);
  await ensureDefaultSite(prisma);

  const existing = await prisma.rule.count();
  if (existing > 0) return { seeded: false, rules: existing };

  const presets = buildPresetRules().map((r) => ({ ...r, matchPath: normalizeRulePath(r.matchPath) }));
  for (const rule of presets) {
    await prisma.rule.create({ data: rule });
  }

  const drafts = readDraftRules();
  for (const draft of drafts) {
    const name = String(draft.name ?? '');
    if (!name) continue;
    await prisma.rule.create({
      data: {
        name,
        enabled: Boolean(draft.enabled ?? false),
        priority: Number(draft.priority ?? 500),
        matchMethod: String(draft.matchMethod ?? '*'),
        matchPath: normalizeRulePath(String(draft.matchPath ?? '')),
        action: String(draft.action ?? 'rewrite'),
        rewritePatch: draft.rewritePatch ? JSON.stringify(draft.rewritePatch) : null,
        note: String(draft.note ?? ''),
      },
    });
  }

  return { seeded: true, rules: presets.length + drafts.length };
}

/** 命令行 seed：显式重置预置项（会覆盖同名规则的配置） */
export async function reseed(prisma: PrismaClient): Promise<number> {
  const presets = buildPresetRules().map((r) => ({ ...r, matchPath: normalizeRulePath(r.matchPath) }));
  for (const rule of presets) {
    const existing = await prisma.rule.findFirst({ where: { name: rule.name } });
    if (existing) {
      await prisma.rule.update({ where: { id: existing.id }, data: rule });
    } else {
      await prisma.rule.create({ data: rule });
    }
  }
  await ensureConfig(prisma);
  return presets.length;
}
