import { h } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { NDialogProvider, NMessageProvider } from 'naive-ui'

const blank = { template: '<div />' }

/** 把视图挂到真实的消息/对话框 provider 下，方便断言用户能看到什么。 */
export async function mountView(component: unknown, path = '/') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'dashboard', component: blank },
      { path: '/dashboard', name: 'dashboard-alias', component: blank },
      { path: '/login', name: 'login', component: blank },
      { path: '/sites', name: 'sites', component: blank },
      { path: '/sites/:id', name: 'site-overview', component: blank },
      { path: '/sites/:id/rules', name: 'site-rules', component: blank },
      { path: '/sites/:id/waf', name: 'site-waf', component: blank },
      { path: '/sites/:id/certs', name: 'site-certs', component: blank },
      { path: '/sites/:id/traffic', name: 'site-traffic', component: blank },
      { path: '/sites/:id/settings', name: 'site-settings', component: blank },
      { path: '/traffic', name: 'traffic', component: blank },
      { path: '/bans', name: 'bans', component: blank },
      { path: '/profile', name: 'profile', component: blank },
    ],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(
    {
      render: () =>
        h(NMessageProvider, null, {
          default: () => h(NDialogProvider, null, { default: () => h(component as never) }),
        }),
    },
    { global: { plugins: [createPinia(), router] }, attachTo: document.body },
  )
  await Promise.resolve()
  return { wrapper, router }
}

export function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined
}
