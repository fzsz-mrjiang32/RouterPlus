import createClient from 'openapi-fetch'
import type { paths } from './schema'

const TOKEN_KEY = 'rp_token'

/** 会话令牌存 localStorage；cookie 由后端 HttpOnly 下发，两种方式都带。 */
export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY) ?? '',
  set: (token: string) => localStorage.setItem(TOKEN_KEY, token),
  clear: () => localStorage.removeItem(TOKEN_KEY),
}

/** 类型化 API 客户端：路径、参数、响应类型全部来自 OpenAPI 生成的 schema。 */
export const client = createClient<paths>({ baseUrl: '' })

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
