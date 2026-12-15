import { bindUi, ui } from '../kernel/ui-binder';
import type { BuiltinPluginModule } from '../kernel/types';

/**
 * 第4条：插件清单只保留 boeyu 一个模块。
 *
 * 过去这里列了 6 个「内置模块」（DNS / 证书 / IP 封禁 / 多站点 / WAF / 反爬），
 * 把本来就写死在主干 service 里的能力伪装成可开关插件，又用「模块关了就隐藏页面」
 * 制造出「没有模块不显示页面」的奇怪逻辑。
 *
 * 现在：
 * - 那 6 个能力的观测打点与搜索已直接写进内核（kernel/core-capabilities.ts），
 *   不再需要「内置模块」外壳；
 * - 插件清单里只有 identity.boeyu 一个真正的模块，它**提供**身份解析 / 策略编辑 /
 *   会话归集能力（见 provides），由内核按能力对外暴露；
 * - 删除 plugins/boeyu 模块后，这些能力从内核消失，主干不残留模块功能。
 *
 * 页面入口不再随模块开关隐藏——功能由模块提供，页面始终可进入，缺能力时显示空状态。
 */

export const BUILTIN_PLUGINS: readonly BuiltinPluginModule[] = [];

/** 唯一的模块：boeyu 协议解析（随代码分发，不再是「外部插件」概念） */
export const EXTERNAL_PLUGINS: readonly BuiltinPluginModule[] = [
  {
    id: 'identity.boeyu',
    name: 'boeyu 协议解析',
    version: '1.3.0',
    description: '解析 boeyu 登录 / 策略响应中的用户名与设备号，提供会话归集与策略编辑能力',
    capabilities: ['identity'],
    provides: ['identity.boeyu', 'strategy.editor', 'sessions', 'device-id-hints'],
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

/** 全部插件（当前仅 boeyu） */
export const ALL_PLUGINS: readonly BuiltinPluginModule[] = [...BUILTIN_PLUGINS, ...EXTERNAL_PLUGINS];
