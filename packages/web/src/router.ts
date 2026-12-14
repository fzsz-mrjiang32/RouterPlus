import { createRouter, createWebHistory } from 'vue-router';
import { useAuthStore } from './stores/auth';
import { CONSOLE_BASE } from './base';

/**
 * 第4条：移除「模块关闭就隐藏页面」的门控。
 * 会话 / 策略等功能由 boeyu 模块本身提供，页面始终可进入——
 * 模块缺失时由页面自身呈现空状态，而不是把入口藏起来伪装成模块化。
 */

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

        // v2.0.0-a14：「站点与路由」合并为单一导航项，顶层 ?view=site|route 两个主分区，
        // 分别内嵌 GatewayView（站点接入）与 RoutingView（请求处理）。
        { path: 'site-routing', name: 'site-routing', component: () => import('./views/SiteRoutingView.vue') },
        // 旧地址兼容：/routing 与 /gateway 都重定向到新页对应主分区，保留子 Tab query。
        { path: 'routing', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'route' } }) },
        // 「更多功能」：文件管理 / 会话 / IP 身份 / 插件 / 统计 / 日志 / 关于 / 文档
        // （原设置页顶部的三个快捷链接也收进这里）
        { path: 'more', name: 'more', component: () => import('./views/MoreView.vue') },

        // ---- 旧地址兼容：全部 redirect 到「站点与路由」对应分区+Tab，书签与文档链接不失效 ----
        { path: 'rules', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'route', tab: to.query.tab ?? 'rules' } }) },
        { path: 'workers', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'route', tab: 'workers' } }) },
        { path: 'rule-groups', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'route', tab: 'groups' } }) },
        { path: 'pages', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'route', tab: 'pages' } }) },
        // F13：策略编辑器（?traffic=<id> 从流量页直达）
        { path: 'strategy', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'route', tab: 'strategy' } }) },

        // 会话页：页内 Tab（会话 / IP 身份）；IP 身份经 ?tab=ip 直达
        { path: 'sessions', name: 'sessions', component: () => import('./views/SessionsView.vue') },
        { path: 'users', redirect: '/sessions' },
        { path: 'users/sessions', redirect: '/sessions' },
        { path: 'users/identities', redirect: '/sessions?tab=ip' },
        { path: 'ip-identities', redirect: '/sessions?tab=ip' },

        // 站点页旧地址：重定向到「站点与路由」的站点分区，保留 Tab
        { path: 'gateway', redirect: (to) => ({ path: '/site-routing', query: { ...to.query, view: 'site', tab: to.query.tab ?? 'sites' } }) },
        { path: 'gateway/ports', redirect: '/site-routing?view=site&tab=ports' },
        { path: 'gateway/dns', redirect: '/site-routing?view=site&tab=dns' },
        { path: 'dns', redirect: '/site-routing?view=site&tab=dns' },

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

  // 第4条：不再按模块开关拦截路由——功能由模块提供，页面始终可进入。
  return true;
});
