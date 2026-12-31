import createClient from 'openapi-fetch'
import type { paths } from './schema'

/**
 * 浏览器端只用 HttpOnly cookie 认证：令牌由后端写到 `rp_session`，
 * JavaScript 读不到，也不落 localStorage。
 * 外部系统用 API Key 走 `Authorization: Bearer npk_...`，由各自的客户端注入。
 *
 * 面板整体挂在可配置的控制台路径下（默认 /_console）。
 * hash 路由下 location.pathname 就是当前前缀，所以接口走相对前缀；
 * dev server 在根路径时得到空串，仍由 Vite 代理到后端。
 */
export const consoleBase = location.pathname.replace(/\/index\.html$/, '').replace(/\/$/, '')

/** 直连 fetch（上传/下载）也要带上内存令牌；cookie 由浏览器自动带。 */
export function authHeaders(): Record<string, string> {
  return memoryToken ? { Authorization: `Bearer ${memoryToken}` } : {}
}

/**
 * 会话令牌只放内存：正常部署靠 HttpOnly cookie；某些预览/反代环境会吞掉
 * Set-Cookie，这时同页面内用内存令牌兜底。**不写 localStorage**，刷新即失效。
 */
let memoryToken = ''
export const sessionToken = {
  get: () => memoryToken,
  set: (token: string) => {
    memoryToken = token
  },
  clear: () => {
    memoryToken = ''
  },
}

/** 401 时回到登录页，带上当前页面，登录后能回原处（§6 #5）。 */
export function redirectToLogin(): void {
  const hash = window.location.hash || '#/dashboard'
  if (hash.startsWith('#/login')) return
  sessionToken.clear()
  const target = hash.startsWith('#') ? hash.slice(1) : hash
  window.location.hash = `#/login?redirect=${encodeURIComponent(target)}`
}

/** 类型化 API 客户端：路径、参数、响应类型全部来自 OpenAPI 生成的 schema。 */
export const client = createClient<paths>({ baseUrl: consoleBase })

client.use({
  onRequest({ request }) {
    if (memoryToken) request.headers.set('Authorization', `Bearer ${memoryToken}`)
    return request
  },
  onResponse({ response }) {
    if (response.status === 401 && !window.location.hash.startsWith('#/login')) {
      redirectToLogin()
    }
    return response
  },
})
