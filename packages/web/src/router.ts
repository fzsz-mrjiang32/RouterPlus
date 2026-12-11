import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from './stores/auth';
import { usePluginsStore } from './stores/plugins';
import { CONSOLE_BASE } from './base';

/**
 * RP++：属于 boeyu 模块的路由。插件关闭后这些页面不可进入，
 * 直接回主页，避免「导航消失了但手输 URL 还能进」的绕过。
 *
 * v1.0.1：策略编辑器从独立页下沉为「路由」页的一个 Tab，门控改为按 path + tab 判断
 * （见下方 beforeEach），否则 /routing?tab=strategy 会绕过开关。
 */
const BOEYU_ROUTES = new Set(['/sessions']);

/**
 * v0.9.0 导航大合并（F10.1/F10.11）：
 * dock 收敛 6 入口（概览/流量/规则/会话/站点/设置），原 15 入口按业务域下沉为页内 Tab
 * 或设置 section。Tab/section 状态一律走 URL query（?tab= / ?section=），可直达可分享。
 * 旧路径全量 redirect，无死链（G.21 契约）。
 */
export const router = createRouter({
  // 控制台挂在自定义前缀下（默认 /_console），路由 base 必须跟着走
  history: createWebHistory(CONSOLE_BASE ? `${CONSOLE_BASE}/` : '/'),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: () => import('./views/LoginView.vue'),
      meta: { public: true },
    },
    {
      path: '/',
      component: () => import('./components/AppShell.vue'),
      children: [
        // v0.11.8：`/` 改为欢迎主页（快捷入口 + 文档提示 + 一言问候）；概览下沉到 /overview
        { path: '', name: 'home', component: () => import('./views/WelcomeView.vue') },
        { path: 'overview', name: 'overview', component: () => import('./views/DashboardView.vue') },
        // 历史链接兼容：/dashboard 与 /?tab= 都重定向到 /overview 并**保留 query**，
        // 统计页签、旧书签继续可用（页签本身已改用规范路径 /overview?tab=stats）。
        { path: 'dashboard', redirect: (to) => ({ path: '/overview', query: to.query }) },
        { path: 'traffic', name: 'traffic', component: () => import('./views/TrafficView.vue') },

        // v1.0.1：「路由」页把请求处理链路的六个环节收进一个页面，六个 Tab 平铺。
        // 规则 / 规则组 / WAF / 策略 / Workers / Pages —— 不再有二级 Tab 嵌套。
        { path: 'routing', name: 'routing', component: () => import('./views/RoutingView.vue') },
        // 「更多功能」：文件管理 / 会话 / IP 身份 / 插件 / 统计 / 日志 / 关于 / 文档
        // （原设置页顶部的三个快捷链接也收进这里）
        { path: 'more', name: 'more', component: () => import('./views/MoreView.vue') },

        // ---- 旧地址兼容：全部 redirect 到 /routing 对应 Tab，书签与文档链接不失效 ----
        { path: 'rules', redirect: (to) => ({ path: '/routing', query: { ...to.query, tab: to.query.tab ?? 'rules' } }) },
        { path: 'workers', redirect: (to) => ({ path: '/routing', query: { ...to.query, tab: 'workers' } }) },
        { path: 'rule-groups', redirect: (to) => ({ path: '/routing', query: { ...to.query, tab: 'groups' } }) },
        { path: 'pages', redirect: (to) => ({ path: '/routing', query: { ...to.query, tab: 'pages' } }) },
        // F13：策略编辑器（?traffic=<id> 从流量页直达）
        { path: 'strategy', redirect: (to) => ({ path: '/routing', query: { ...to.query, tab: 'strategy' } }) },

        // 会话页：页内 Tab（会话 / IP 身份）；IP 身份经 ?tab=ip 直达
        { path: 'sessions', name: 'sessions', component: () => import('./views/SessionsView.vue') },
        { path: 'users', redirect: '/sessions' },
        { path: 'users/sessions', redirect: '/sessions' },
        { path: 'users/identities', redirect: '/sessions?tab=ip' },
        { path: 'ip-identities', redirect: '/sessions?tab=ip' },

        // 站点页：页内 Tab 追加 DNS / 端口 pane（原三 pane 不动）
        { path: 'gateway', name: 'gateway', component: () => import('./views/GatewayView.vue') },
        { path: 'gateway/ports', redirect: '/gateway?tab=ports' },
        { path: 'gateway/dns', redirect: '/gateway?tab=dns' },
        { path: 'dns', redirect: '/gateway?tab=dns' },

        // 设置：单层锚点结构；统计/插件/日志/关于/文件下沉为 section（文件保留一级入口）
        { path: 'settings', name: 'settings', component: () => import('./views/SettingsView.vue') },
        { path: 'settings/plugins', redirect: '/settings?section=plugins' },
        { path: 'settings/logs', redirect: '/settings?section=logs' },
        { path: 'settings/about', redirect: '/settings?section=about' },
        { path: 'stats', redirect: '/settings?section=stats' },
        { path: 'plugins', redirect: '/settings?section=plugins' },
        { path: 'about', redirect: '/settings?section=about' },
        { path: 'files', name: 'files', component: () => import('./views/FilesView.vue') },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

router.beforeEach(async (to) => {
  const auth = useAuthStore();
  if (to.meta.public) return true;

  if (!auth.checked) await auth.check();
  if (!auth.authed) return { path: '/login', query: { next: to.fullPath } };

  // RP++：boeyu 模块关闭后，会话页不可进入
  if (BOEYU_ROUTES.has(to.path)) {
    const plugins = usePluginsStore();
    await plugins.loadAndSync();
    if (!plugins.boeyuEnabled) return { path: '/' };
  }
  // 策略编辑器现在是 /routing 的一个 Tab：关闭 boeyu 时把它退回规则列表，
  // 而不是整页踢走（同一页面里的其它 Tab 仍然可用）
  if (to.path === '/routing' && to.query.tab === 'strategy') {
    const plugins = usePluginsStore();
    await plugins.loadAndSync();
    if (!plugins.boeyuEnabled) return { path: '/routing', query: { ...to.query, tab: 'rules' } };
  }
  return true;
});
