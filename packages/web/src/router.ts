import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from './stores/auth';
import { usePluginsStore } from './stores/plugins';
import { CONSOLE_BASE } from './base';

/**
 * RP++：属于 boeyu 模块的路由。插件关闭后这些页面不可进入，
 * 直接回主页，避免「导航消失了但手输 URL 还能进」的绕过。
 */
const BOEYU_ROUTES = new Set(['/strategy', '/sessions']);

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

        // 规则页：页内 Tab（规则 / 规则组 / WAF 访问控制）；规则组经 ?tab=groups 直达
        { path: 'rules', name: 'rules', component: () => import('./views/RulesView.vue') },
        // RP++ Workers：自托管脚本运行时（侧栏 + 主页入口，不占底栏 5 项）
        { path: 'workers', name: 'workers', component: () => import('./views/WorkersView.vue') },
        // F13：策略编辑器（?traffic=<id> 从流量页直达）
        { path: 'strategy', name: 'strategy', component: () => import('./views/StrategyView.vue') },
        { path: 'rule-groups', redirect: '/rules?tab=groups' },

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

  // RP++：boeyu 模块关闭后，策略编辑器 / 会话不可进入
  if (BOEYU_ROUTES.has(to.path)) {
    const plugins = usePluginsStore();
    await plugins.loadAndSync();
    if (!plugins.boeyuEnabled) return { path: '/' };
  }
  return true;
});
