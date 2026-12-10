import { bindUi, ui } from '../kernel/ui-binder';
import type { BuiltinPluginModule } from '../kernel/types';

/**
 * v0.11.4 内置插件模块（除 boeyu 协议外全部内嵌）。
 *
 * 「内嵌」的含义：插件的能力实现就在本仓库里，随 OTA 一起分发，
 * 不依赖外部包或动态 require（保证升级包可预测）。boeyu 协议插件保持独立，
 * 因为它绑定特定客户端的报文结构，替换成本最高、也最容易被单独裁剪。
 *
 * 每个模块只声明：元信息 + 默认配置 + UI binder 字段 + 关心的 hook/event。
 * 业务逻辑仍在各自 service（DNS/证书/封禁/多站点/反爬），内核负责装配与可观测性。
 */
export const BUILTIN_PLUGINS: readonly BuiltinPluginModule[] = [
  {
    id: 'dns.cloudflare',
    name: 'Cloudflare DNS',
    version: '1.1.0',
    description: '管理域名 A 记录、为 ACME 写入 TXT 记录（Zone:Read + DNS:Edit）',
    capabilities: ['dns'],
    defaultEnabled: true,
    defaultConfig: { defaultProxied: false, defaultTtl: 300 },
    ui: bindUi([
      ui.toggle('defaultProxied', '默认开启云代理', false, '新建 A/AAAA/CNAME 记录时默认打开橙色云'),
      ui.select(
        'defaultTtl',
        '默认 TTL',
        300,
        [
          { value: 60, label: '1 分钟' },
          { value: 300, label: '5 分钟' },
          { value: 3600, label: '1 小时' },
          { value: 86400, label: '1 天' },
        ],
        '新建记录未指定 TTL 时使用',
      ),
    ]),
    listens: ['cert:issued'],
  },
  {
    id: 'cert.letsencrypt',
    name: "Let's Encrypt 自动签发",
    version: '1.1.0',
    description: 'DNS-01 校验，支持通配符，30 天内自动续期',
    capabilities: ['certificate'],
    defaultEnabled: true,
    defaultConfig: { directory: 'production', renewBeforeDays: 30 },
    ui: bindUi([
      ui.select(
        'directory',
        '签发环境',
        'production',
        [
          { value: 'production', label: '正式环境' },
          { value: 'staging', label: '测试环境（不计入速率限制）' },
        ],
        '调试阶段用测试环境，避免触发 Let\'s Encrypt 速率限制',
      ),
      ui.number('renewBeforeDays', '提前续期天数', 30, { min: 1, max: 60, hint: '证书到期前多少天开始自动续期' }),
    ]),
    listens: ['dns:record-written'],
  },
  {
    id: 'security.ipban',
    name: 'IP 封禁',
    version: '1.2.0',
    description: '命中黑名单的客户端 IP 按方式处置（丢弃连接 999 / 返回 403）。封禁列表已单列到「设置 → IP 封禁」',
    capabilities: ['security'],
    defaultEnabled: true,
    defaultConfig: {},
    ui: bindUi([]),
    listens: ['ban:applied'],
    // 封禁落地后打点并广播：其它插件（WAF / 反爬）可订阅做联动，不需要 import 封禁服务
    hooks: {
      'ban:applied': async (ctx, api) => {
        const ip = String(ctx.payload.ip ?? '');
        api.bump('ipban:banned');
        await api.emit('ipban:observed', { ip, method: ctx.payload.method ?? 'drop' });
      },
    },
  },
  {
    id: 'gateway.multisite',
    name: '多站点转发',
    version: '1.1.0',
    description: '按端口 + 域名分发到不同上游，支持 SNI 证书',
    capabilities: ['proxy'],
    defaultEnabled: true,
    defaultConfig: { defaultProxy: true },
    ui: bindUi([
      ui.toggle('defaultProxy', '未匹配站点时走默认上游', true, '关闭后未匹配任何站点的请求直接 404'),
    ]),
    listens: ['traffic:recorded'],
    hooks: {
      'traffic:recorded': (ctx, api) => {
        api.bump('multisite:recorded');
        const site = String(ctx.payload.siteName ?? '');
        if (site) api.bump(`multisite:site:${site}`);
      },
    },
  },
  {
    id: 'security.waf',
    name: 'WAF 访问控制',
    version: '1.1.0',
    description: 'IP 段 / 地域黑白名单；白名单支持「仅允许」语义，命中即放行或拦截',
    capabilities: ['security', 'waf'],
    defaultEnabled: true,
    defaultConfig: { whitelistMode: 'only' },
    ui: bindUi([
      ui.select(
        'whitelistMode',
        '白名单语义',
        'only',
        [
          { value: 'only', label: '仅允许（名单外拦截）' },
          { value: 'exempt', label: '仅豁免（旧行为）' },
        ],
        '与「规则 → WAF 访问控制」里的开关同源，这里只作展示与快速切换',
      ),
    ]),
    listens: ['ban:applied', 'traffic:recorded'],
    hooks: {
      'traffic:recorded': (ctx, api) => {
        if (!ctx.payload.wafHit) return;
        api.bump('waf:hit');
      },
    },
  },
  {
    id: 'security.crawler',
    name: '智能反爬',
    version: '1.0.0',
    description: '多维爬虫度评分（4xx 加分、5xx 不计分），支持按滑动窗口自动封禁并聚合 CIDR 网段',
    capabilities: ['security', 'crawler'],
    defaultEnabled: true,
    defaultConfig: { enabled: true, autoBan: false },
    ui: bindUi([
      ui.toggle('enabled', '启用爬虫度评分', true, '关闭后不计算爬虫分，自动封禁同时停用'),
      ui.toggle('autoBan', '自动封禁', false, '窗口内达标次数超过阈值时自动封禁来源 IP'),
    ]),
    listens: ['crawler:scored', 'ban:applied'],
    hooks: {
      'crawler:scored': (ctx, api) => {
        const score = Number(ctx.payload.score ?? 0);
        api.bump('crawler:scored');
        if (score >= 65) api.bump('crawler:high');
      },
    },
  },
];

/** 外部插件（不内嵌）：boeyu 协议解析随客户端报文结构演进，单独维护 */
export const EXTERNAL_PLUGINS: readonly BuiltinPluginModule[] = [
  {
    id: 'identity.boeyu',
    external: true,
    name: 'boeyu 协议解析',
    version: '1.2.0',
    description: '从登录 / 策略下发响应中解析用户名、deviceKey、token，建立身份映射（外部协议插件）',
    capabilities: ['identity'],
    defaultEnabled: true,
    defaultConfig: { parseLogin: true, parseStrategy: true, ttlHours: 12 },
    ui: bindUi([
      ui.toggle('parseLogin', '解析登录响应', true, '从登录接口响应中提取用户名 / deviceKey / token'),
      ui.toggle('parseStrategy', '解析策略下发', true, '策略接口返回的用户组信息也写入身份映射'),
      ui.number('ttlHours', '身份缓存（小时）', 12, { min: 1, max: 168, hint: '超过该时长未再出现则视为离线' }),
    ]),
    listens: ['identity:login'],
    hooks: {
      'identity:login': (ctx, api) => {
        api.bump('boeyu:login');
        void ctx;
      },
    },
  },
];

/** 全部插件（内嵌在前，外部在后） */
export const ALL_PLUGINS: readonly BuiltinPluginModule[] = [...BUILTIN_PLUGINS, ...EXTERNAL_PLUGINS];
