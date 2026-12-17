import { createRouter, createWebHashHistory } from 'vue-router'
import { useAuthStore } from '../stores/auth'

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
            { path: 'rules', name: 'site-rules', component: () => import('../views/RulesView.vue'), meta: { title: '站点规则' } },
            { path: 'waf', name: 'site-waf', component: () => import('../views/WafView.vue'), meta: { title: '站点 WAF' } },
            { path: 'certs', name: 'site-certs', component: () => import('../views/CertsView.vue'), meta: { title: '站点证书' } },
            { path: 'traffic', name: 'site-traffic', component: () => import('../views/TrafficView.vue'), meta: { title: '站点流量' } },
          ],
        },
        { path: 'rules', name: 'rules', component: () => import('../views/RulesView.vue'), meta: { title: '规则' } },
        { path: 'waf', name: 'waf', component: () => import('../views/WafView.vue'), meta: { title: 'WAF' } },
        { path: 'bans', name: 'bans', component: () => import('../views/BansView.vue'), meta: { title: '封禁' } },
        { path: 'traffic', name: 'traffic', component: () => import('../views/TrafficView.vue'), meta: { title: '流量' } },
        { path: 'certs', name: 'certs', component: () => import('../views/CertsView.vue'), meta: { title: '证书' } },
        { path: 'users', name: 'users', component: () => import('../views/UsersView.vue'), meta: { title: '账号' } },
        { path: 'api-keys', name: 'api-keys', component: () => import('../views/ApiKeysView.vue'), meta: { title: 'API Key' } },
        { path: 'settings', name: 'settings', component: () => import('../views/SettingsView.vue'), meta: { title: '设置' } },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/dashboard' },
  ],
})

router.beforeEach(async (to) => {
  if (to.meta.public) return true
  const auth = useAuthStore()
  if (!auth.ready) {
    const ok = await auth.fetchMe()
    if (!ok) return { path: '/login', query: { redirect: to.fullPath } }
  }
  if (!auth.username) return { path: '/login', query: { redirect: to.fullPath } }
  return true
})
