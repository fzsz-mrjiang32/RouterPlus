import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * F10.1 导航大合并结构锁定（架构 §I.1.1 / G.21）：
 * 1. dock 恰好 6 入口，且每个 dock 路径都能在侧栏 navGroups 里命中
 *    （navItems.find 过滤会让缺失项静默缩编——本 spec 防回归）；
 * 2. dockMore「更多」弹层不复活；
 * 3. router.ts 旧路径 redirect 表逐条无死链：redirect 目标必须是真实路由，
 *    且目标 ?tab= / ?section= 键值在目标视图源码中真实存在。
 *
 * 说明：web 侧无独立 vitest 环境，本 spec 从 server 包以**源码文本解析**方式锁定
 * 前端导航契约（与 dock-state.spec 的复制式纯函数策略互补：这里锁的是清单本身）。
 */

const WEB_SRC = path.resolve(fileURLToPath(import.meta.url), '../../../web/src');
const routerSrc = readFileSync(path.join(WEB_SRC, 'router.ts'), 'utf8');
const shellSrc = readFileSync(path.join(WEB_SRC, 'components', 'AppShell.vue'), 'utf8');

interface RouteEntry {
  /** router path（子路由为相对路径，根为 ''） */
  path: string;
  /** 懒加载组件的 import 路径（如 './views/RulesView.vue'）；redirect 路由为 undefined */
  component?: string;
  /** redirect 目标（如 '/rules?tab=groups'） */
  redirect?: string;
}

/** 逐条解析 router.ts 的路由对象：{ path: 'x', name?, component: () => import('..') | redirect: '..' } */
function parseRoutes(src: string): RouteEntry[] {
  const entries: RouteEntry[] = [];
  const re = /\{\s*path:\s*'([^']+)'\s*,\s*(?:name:\s*'[^']+'\s*,\s*)?(component:\s*\(\)\s*=>\s*import\('([^']+)'\)|redirect:\s*'([^']+)')/g;
  for (const m of src.matchAll(re)) {
    entries.push({ path: m[1], component: m[3], redirect: m[4] });
  }
  return entries;
}

const routes = parseRoutes(routerSrc);
/** 真实路由（有 component）：AppShell 子路由以相对路径记录 */
const realRoutes = routes.filter((r) => r.component !== undefined);

function findRealRoute(urlPath: string): RouteEntry | undefined {
  // '/' 既是 AppShell 壳路由（path: '/'），也等价于概览子路由（path: ''）
  const candidates = urlPath === '/' ? ['', '/'] : [urlPath.replace(/^\//, '')];
  return realRoutes.find((r) => candidates.includes(r.path));
}

/** 去掉行注释与 HTML 注释，避免文档性提及干扰「不得复活」类断言 */
function stripComments(src: string): string {
  return src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

describe('v0.10.0 导航收敛：侧栏与底栏同源 5 项', () => {
  /** 从 navGroups 声明区抽出所有带 dock:true 的 path */
  function dockPaths(): string[] {
    const navSrc = shellSrc.slice(shellSrc.indexOf('const navGroups'), shellSrc.indexOf('const navItems'));
    const entries = navSrc.split(/(?=path: ')/).filter((s) => s.includes('dock: true'));
    return entries.map((s) => /path: '([^']+)'/.exec(s)?.[1]).filter((p): p is string => !!p);
  }

  it('底栏恰好 5 项、无重复（总览/流量/规则/站点/设置）', () => {
    const paths = dockPaths();
    expect(paths).toHaveLength(5);
    expect(new Set(paths).size).toBe(5);
    for (const p of ['/', '/traffic', '/rules', '/gateway', '/settings']) {
      expect(paths).toContain(p);
    }
  });

  it('dockPrimary 从 navItems 单一数据源过滤生成，不再有独立 DOCK_PRIMARY_PATHS', () => {
    expect(shellSrc).toContain('navItems.filter((i) => i.dock)');
    expect(stripComments(shellSrc)).not.toMatch(/DOCK_PRIMARY_PATHS/);
  });

  it('每条 dock 路径都是真实路由（防静默缩编）', () => {
    for (const p of dockPaths()) {
      expect(findRealRoute(p), `dock 路径 ${p} 必须是真实路由`).toBeDefined();
    }
  });

  it('dockMore「更多」弹层不复活', () => {
    const code = stripComments(shellSrc);
    expect(code).not.toMatch(/dockMore/);
    expect(code).not.toMatch(/dock-more/);
  });

  it('下沉入口仍可达：策略在规则页 Tab、端口/DNS 在站点页 Tab、会话/文件在设置快捷入口', () => {
    expect(shellSrc).toContain('?tab=strategy');
    expect(shellSrc).toContain('sidebarCollapsed'); // 折叠开关存在
    const rulesSrc = readFileSync(path.join(WEB_SRC, 'views', 'RulesView.vue'), 'utf8');
    expect(rulesSrc).toContain("'strategy'");
    const settingsSrc = readFileSync(path.join(WEB_SRC, 'views', 'SettingsView.vue'), 'utf8');
    // v0.10.1：快捷入口必须走 RouterLink（裸 a href 会丢控制台前缀，
    // 点下去请求的是 https://host/sessions，控制台直接消失）
    expect(settingsSrc).toContain('<RouterLink to="/sessions"');
    expect(settingsSrc).toContain('<RouterLink to="/files"');
    expect(settingsSrc).not.toMatch(/<a href="\/(sessions|files|ip-identities)"/);
  });
});

describe('redirect 表无死链（F10.1：旧 15 入口全量 301 式迁移）', () => {
  /** redirect 目标 → 目标视图必须支持的 tab/section 键值 */
  const VIEW_OF: Record<string, string> = {};
  for (const r of realRoutes) {
    if (r.component) VIEW_OF[`/${r.path}`] = r.component;
  }

  const redirectRoutes = routes.filter((r) => r.redirect !== undefined);

  it('redirect 路由确实存在（防止有人删掉迁移表）', () => {
    expect(redirectRoutes.length).toBeGreaterThanOrEqual(12);
  });

  for (const r of redirectRoutes) {
    const target = r.redirect!;
    const [targetPath, query = ''] = target.split('?');
    const label = `${r.path} → ${target}`;

    it(`${label}：目标路径是真实路由`, () => {
      // catch-all 兜底（pathMatch）单独放行
      if (r.path.includes('pathMatch')) return;
      expect(findRealRoute(targetPath), `${label} 死链`).toBeDefined();
    });

    it(`${label}：目标视图支持对应 tab/section 键`, () => {
      if (!query || r.path.includes('pathMatch')) return;
      const comp = VIEW_OF[targetPath.replace(/\/$/, '')] ?? findRealRoute(targetPath)?.component;
      expect(comp).toBeDefined();
      const viewSrc = readFileSync(path.join(WEB_SRC, comp!.replace(/^\.\//, '')), 'utf8');
      for (const kv of query.split('&')) {
        const value = kv.split('=')[1];
        expect(viewSrc, `${label}：视图 ${comp} 未实现键值 '${value}'`).toContain(`'${value}'`);
      }
    });
  }

  // 抽查关键迁移项（PRD §5.1 文字树）：至少 5 条
  it('抽查：规则组/IP 身份/DNS/端口/插件/统计/关于 迁移目标全部到位', () => {
    const flat = routes.map((r) => `${r.path}=>${r.redirect ?? ''}`).join('|');
    for (const pair of [
      'rule-groups=>/rules?tab=groups',
      'users/identities=>/sessions?tab=ip',
      'ip-identities=>/sessions?tab=ip',
      'gateway/dns=>/gateway?tab=dns',
      'dns=>/gateway?tab=dns',
      'gateway/ports=>/gateway?tab=ports',
      'plugins=>/settings?section=plugins',
      'stats=>/settings?section=stats',
      'about=>/settings?section=about',
    ]) {
      expect(flat).toContain(pair);
    }
  });
});
