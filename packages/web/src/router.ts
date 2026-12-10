import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from './stores/auth';
import { CONSOLE_BASE } from './base';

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
        { path: '', name: 'overview', component: () => import('./views/DashboardView.vue') },
        // issue #1：概览页页签曾指向 /dashboard?tab=stats，但路由表没有 /dashboard，
        // 兜底重定向会丢掉 query，导致统计页签点不进去、分享链接也回不到统计页。
        // 这里补一条重定向并**保留 query**，历史链接与书签继续可用；
        // 页签本身已改用规范路径 /?tab=stats（见 DashboardView 的 DASH_TABS）。
        { path: 'dashboard', redirect: (to) => ({ path: '/', query: to.query }) },
        { path: 'traffic', name: 'traffic', component: () => import('./views/TrafficView.vue') },

        // 规则页：页内 Tab（规则 / 规则组 / WAF 访问控制）；规则组经 ?tab=groups 直达
        { path: 'rules', name: 'rules', component: () => import('./views/RulesView.vue') },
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
  return true;
});
