import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 导航 IA 结构锁定（架构 §I.1.1 / G.21，v1.0.1 口径）：
 * 1. dock 恰好 7 入口，且每个 dock 路径都能在侧栏 navGroups 里命中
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
  /** redirect 目标（如 '/routing?tab=rules'） */
  redirect?: string;
}

/**
 * 逐条解析 router.ts 的路由对象。v1.0.1 起 redirect 有两种写法：
 * - 字符串：`redirect: '/gateway?tab=dns'`
 * - 函数式（需要保留/合并 query）：`redirect: (to) => ({ path: '/routing', query: { ...to.query, tab: 'rules' } })`
 * 函数式统一归一成 `path?tab=value` / `path?section=value` 便于后续断言。
 */
function parseRoutes(src: string): RouteEntry[] {
  const entries: RouteEntry[] = [];
  for (const line of src.split('\n')) {
    // 首页子路由写作 `path: ''`（空串合法），故用 * 而非 +
    const pathMatch = /path:\s*'([^']*)'/.exec(line);
    if (!pathMatch) continue;
    const p = pathMatch[1];

    const comp = /component:\s*\(\)\s*=>\s*import\('([^']+)'\)/.exec(line);
    if (comp) {
      entries.push({ path: p, component: comp[1] });
      continue;
    }

    const strRedirect = /redirect:\s*'([^']+)'/.exec(line);
    if (strRedirect) {
      entries.push({ path: p, redirect: strRedirect[1] });
      continue;
    }

    const fnRedirect = /redirect:\s*\(to\)\s*=>/.exec(line);
    if (fnRedirect) {
      const after = line.slice(fnRedirect.index);
      const target = /path:\s*'([^']+)'/.exec(after);
      if (!target) continue;
      // view/tab/section 值可能是字面量，也可能是 `to.query.tab ?? 'rules'` 形式。
      // v2.0.0-a14：站点与路由合并后 redirect 同时带 view 与 tab，全部收集。
      const pairs: string[] = [];
      for (const m of after.matchAll(/(view|tab|section):\s*(?:to\.query\.\w+\s*\?\?\s*)?'([^']*)'/g)) {
        pairs.push(`${m[1]}=${m[2]}`);
      }
      entries.push({ path: p, redirect: pairs.length ? `${target[1]}?${pairs.join('&')}` : target[1] });
    }
  }
  return entries;
}

const routes = parseRoutes(routerSrc);
/** 真实路由（有 component）：AppShell 子路由以相对路径记录 */
const realRoutes = routes.filter((r) => r.component !== undefined);

function findRealRoute(urlPath: string): RouteEntry | undefined {
  // '/' 既是 AppShell 壳路由（path: '/'），也等价于首页子路由（path: ''）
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

/** 目标路径 → 该视图的源码（用于校验 ?tab= / ?section= 键值真实存在） */
function viewSourceOf(targetPath: string): string | undefined {
  const comp = findRealRoute(targetPath)?.component;
  if (!comp) return undefined;
  return readFileSync(path.join(WEB_SRC, comp.replace(/^\.\//, '')), 'utf8');
}

describe('导航收敛：侧栏与底栏同源 7 项', () => {
  /** 从 navGroups 声明区抽出所有带 dock:true 的 path */
  function dockPaths(): string[] {
    const navSrc = shellSrc.slice(shellSrc.indexOf('const navGroups'), shellSrc.indexOf('const navItems'));
    const entries = navSrc.split(/(?=path: ')/).filter((s) => s.includes('dock: true'));
    return entries.map((s) => /path: '([^']+)'/.exec(s)?.[1]).filter((p): p is string => !!p);
  }

  it('底栏恰好 6 项、无重复（主页/概览/流量/站点与路由/更多/设置）', () => {
    const paths = dockPaths();
    expect(paths).toHaveLength(6);
    expect(new Set(paths).size).toBe(6);
    for (const p of ['/', '/overview', '/traffic', '/site-routing', '/more', '/settings']) {
      expect(paths).toContain(p);
    }
    // v2.0.0-a14：站点与路由已合并，旧的两个独立入口不得复活
    expect(paths).not.toContain('/gateway');
    expect(paths).not.toContain('/routing');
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

  it('下沉入口仍可达：策略/规则组在路由页 Tab、端口/DNS 在站点页 Tab、文件/会话在更多页', () => {
    expect(shellSrc).toContain('sidebarCollapsed'); // 折叠开关存在
    const routingSrc = readFileSync(path.join(WEB_SRC, 'views', 'RoutingView.vue'), 'utf8');
    for (const tab of ['rules', 'groups', 'waf', 'strategy', 'workers', 'pages']) {
      expect(routingSrc, `路由页缺少 Tab '${tab}'`).toContain(`'${tab}'`);
    }
    const moreSrc = readFileSync(path.join(WEB_SRC, 'views', 'MoreView.vue'), 'utf8');
    // 更多页快捷入口必须走 RouterLink（裸 a href 会丢控制台前缀，
    // 点下去请求的是 https://host/sessions，控制台直接消失）
    expect(moreSrc).toContain('<RouterLink');
    expect(moreSrc).not.toMatch(/<a\s[^>]*href="\/(sessions|files|settings)/);
    for (const p of ['/sessions', '/files']) {
      expect(moreSrc, `更多页缺少入口 ${p}`).toContain(p);
    }
  });
});

describe('「更多功能」卡片入口无死链', () => {
  const moreSrc = readFileSync(path.join(WEB_SRC, 'views', 'MoreView.vue'), 'utf8');

  /** entries 数组里的 to（形如 `{ to: '/sessions?tab=ip', ... }`） */
  const targets = [...moreSrc.matchAll(/\{\s*to:\s*'([^']+)'/g)].map((m) => m[1]);

  it('至少 6 张卡片（文件/会话/IP/插件/统计/日志/文档/关于）', () => {
    expect(targets.length).toBeGreaterThanOrEqual(6);
  });

  it('每张卡片的路径都是真实路由，query 键值在目标视图里真实存在', () => {
    for (const target of targets) {
      const [p, query = ''] = target.split('?');
      const src = viewSourceOf(p);
      expect(src, `更多页入口 ${target} 指向的路由不存在`).toBeDefined();
      for (const kv of query ? query.split('&') : []) {
        const value = kv.split('=')[1];
        expect(src, `更多页入口 ${target}：目标视图未实现 '${value}'`).toContain(`'${value}'`);
      }
    }
  });
});

describe('redirect 表无死链（旧入口全量 301 式迁移）', () => {
  /** redirect 目标 → 目标视图组件路径 */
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

    it(`${label}：目标视图支持对应 view/tab/section 键`, () => {
      if (!query || r.path.includes('pathMatch')) return;
      const comp = VIEW_OF[targetPath.replace(/\/$/, '')] ?? findRealRoute(targetPath)?.component;
      expect(comp).toBeDefined();
      const viewSrc = readFileSync(path.join(WEB_SRC, comp!.replace(/^\.\//, '')), 'utf8');
      for (const kv of query.split('&')) {
        const [key, value] = kv.split('=');
        // v2.0.0-a14：site-routing 容器的 tab 由内嵌视图实现；view 由容器实现。
        let checkSrc = viewSrc;
        if (targetPath === '/site-routing' && key === 'tab') {
          const siteTabs = ['sites', 'certs', 'modules', 'ports', 'dns'];
          const embedded = siteTabs.includes(value) ? 'GatewayView.vue' : 'RoutingView.vue';
          checkSrc = readFileSync(path.join(WEB_SRC, 'views', embedded), 'utf8');
        }
        expect(checkSrc, `${label}：视图 ${comp} 未实现键值 '${value}'`).toContain(`'${value}'`);
      }
    });
  }

  // 抽查关键迁移项（PRD §5.1 文字树）：旧地址必须仍能落到新 Tab
  it('抽查：规则/规则组/WAF/策略/Workers/Pages/IP 身份/DNS/端口/插件/统计/关于 迁移目标全部到位', () => {
    const flat = routes.map((r) => `${r.path}=>${r.redirect ?? ''}`).join('|');
    for (const pair of [
      'rules=>/site-routing?view=route&tab=rules',
      'rule-groups=>/site-routing?view=route&tab=groups',
      'strategy=>/site-routing?view=route&tab=strategy',
      'workers=>/site-routing?view=route&tab=workers',
      'pages=>/site-routing?view=route&tab=pages',
      'users/identities=>/sessions?tab=ip',
      'ip-identities=>/sessions?tab=ip',
      'gateway/dns=>/site-routing?view=site&tab=dns',
      'dns=>/site-routing?view=site&tab=dns',
      'gateway/ports=>/site-routing?view=site&tab=ports',
      'plugins=>/settings?section=plugins',
      'stats=>/settings?section=stats',
      'about=>/settings?section=about',
    ]) {
      expect(flat, `缺少迁移项 ${pair}`).toContain(pair);
    }
  });
});
