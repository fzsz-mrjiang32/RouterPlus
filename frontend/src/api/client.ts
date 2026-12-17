import createClient from 'openapi-fetch'
import type { paths } from './schema'

const TOKEN_KEY = 'rp_token'

/** 会话令牌存 localStorage；cookie 由后端 HttpOnly 下发，两种方式都带。 */
export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY) ?? '',
  set: (token: string) => localStorage.setItem(TOKEN_KEY, token),
  clear: () => localStorage.removeItem(TOKEN_KEY),
}

/**
 * 面板整体挂在可配置的控制台路径下（默认 /_console）。
 * hash 路由下 location.pathname 就是当前前缀，所以接口走相对前缀；
 * dev server 在根路径时得到空串，仍由 Vite 代理到后端。
 */
const consoleBase = location.pathname.replace(/\/index\.html$/, '').replace(/\/$/, '')

/** 类型化 API 客户端：路径、参数、响应类型全部来自 OpenAPI 生成的 schema。 */
export const client = createClient<paths>({ baseUrl: consoleBase })

client.use({
  onRequest({ request }) {
    const token = tokenStore.get()
    if (token) request.headers.set('Authorization', `Bearer ${token}`)
    return request
  },
  onResponse({ response }) {
    if (response.status === 401 && !window.location.hash.startsWith('#/login')) {
      tokenStore.clear()
      window.location.hash = '#/login'
    }
    return response
  },
})
