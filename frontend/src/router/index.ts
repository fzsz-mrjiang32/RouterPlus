import { createRouter, createWebHashHistory } from 'vue-router'
import { useAuthStore } from '../stores/auth'

/**
 * 路由名必须写成单行字面量：xtask scan 逐行抓它和 capabilities.yaml 比对。
 * `/sites/0/*` 保留给全局规则 / 证书 / 流量，但 `/sites/0/settings` 已上移为一级 `/settings`。
 */
export const router = createRouter({
  // hash 路由：部署在 /_console 前缀下、任意反代后都能直接打开
  history: createWebHashHistory(),
  routes: [
    { path: '/login', name: 'login', component: () => import('../views/LoginView.vue'), meta: { public: true } },
    {
      path: '/',
      component: () => import('../layouts/DefaultLayout.vue'),
      children: [
        { path: '', redirect: '/dashboard' },
        { path: 'dashboard', name: 'dashboard', component: () => import('../views/DashboardView.vue'), meta: { title: '概览' } },
        { path: 'sites', name: 'sites', component: () => import('../views/SitesView.vue'), meta: { title: '站点' } },
        { path: 'profile', name: 'profile', component: () => import('../views/ProfileView.vue'), meta: { title: '个人资料' } },
        {
          path: 'sites/:id',
          children: [
            { path: '', name: 'site-overview', component: () => import('../views/SiteDetailView.vue'), meta: { title: '站点' } },
            { path: 'pages', name: 'site-pages', component: () => import('../views/PagesView.vue'), meta: { title: '页面' } },
            { path: 'rules', name: 'site-rules', component: () => import('../views/RulesView.vue'), meta: { title: '站点规则' } },
            { path: 'certs', name: 'site-certs', component: () => import('../views/CertsView.vue'), meta: { title: '站点证书' } },
            { path: 'traffic', name: 'site-traffic', component: () => import('../views/TrafficView.vue'), meta: { title: '站点流量' } },
            { path: 'settings', name: 'site-settings', component: () => import('../views/SiteSettingsView.vue'), meta: { title: '站点设置' } },
          ],
        },
        { path: 'rules', redirect: '/sites/0/rules' },
        { path: 'bans', name: 'bans', component: () => import('../views/BansView.vue'), meta: { title: '封禁' } },
        { path: 'traffic', name: 'traffic', component: () => import('../views/TrafficView.vue'), meta: { title: '流量' } },
        { path: 'certs', redirect: '/sites/0/certs' },
        { path: 'users', name: 'users', component: () => import('../views/UsersView.vue'), meta: { title: '账号' } },
        { path: 'files', name: 'files', component: () => import('../views/FilesView.vue'), meta: { title: '文件' } },
        { path: 'pages', name: 'pages', component: () => import('../views/PagesView.vue'), meta: { title: '页面' } },
        { path: 'api-keys', name: 'api-keys', component: () => import('../views/ApiKeysView.vue'), meta: { title: 'API Key' } },
        { path: 'settings', name: 'settings', component: () => import('../views/SettingsView.vue'), meta: { title: '设置' } },
        { path: 'sites/0/settings', redirect: '/settings' },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/dashboard' },
  ],
})

/** 并发导航共用同一次探测请求（§6 #25）。 */
let pendingMe: Promise<boolean | 'error'> | null = null

router.beforeEach(async (to) => {
  if (to.meta.public) return true
  const auth = useAuthStore()
  // 探测失败（网络抖动）不清 ready，也不把用户钉在登录页（§6 #24）
  if (!auth.ready) {
    if (!pendingMe) {
      pendingMe = auth.fetchMe().finally(() => {
        pendingMe = null
      })
    }
    const ok = await pendingMe
    if (ok === 'error') return true
    if (ok === false && !auth.username) return { path: '/login', query: { redirect: to.fullPath } }
  }
  if (!auth.username) return { path: '/login', query: { redirect: to.fullPath } }
  return true
})
