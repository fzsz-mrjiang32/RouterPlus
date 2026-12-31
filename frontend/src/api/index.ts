import type { components } from './schema'
import { authHeaders, client, consoleBase, redirectToLogin, sessionToken } from './client'

export type Site = components['schemas']['Site']
export type SiteInput = components['schemas']['SiteInput']
export type Rule = components['schemas']['Rule']
export type RuleInput = components['schemas']['RuleInput']
export type Ban = components['schemas']['Ban']
export type BanInput = components['schemas']['BanInput']
export type Cert = components['schemas']['Cert']
export type TrafficLog = components['schemas']['TrafficLog']
export type TrafficDetail = components['schemas']['TrafficDetail']
export type WsSessionInfo = components['schemas']['WsSessionInfo']
export type Overview = components['schemas']['Overview']
export type SystemInfo = components['schemas']['SystemInfo']
export type LoginRequest = components['schemas']['LoginRequest']
export type User = components['schemas']['User']
export type UserInput = components['schemas']['UserInput']
export type Page = components['schemas']['Page']
export type PageInput = components['schemas']['PageInput']
export type ApiKey = components['schemas']['ApiKey']
export type ApiKeyCreated = components['schemas']['ApiKeyCreated']

/** 运行期参数（`/api/settings` 的 runtime 块）：保存即生效，重启保留 */
export interface RuntimeSettings {
  captureMaxBytes: number
  cacheMaxEntries: number
  cacheMaxBodyBytes: number
  banAllowLoopback: boolean
  loginMaxAttempts: number
  loginWindowSecs: number
  loginLockSecs: number
  loginLockMaxSecs: number
  botScoreEmpty: number
  botScoreScanner: number
  botScoreHeadless: number
  botScoreClient: number
  botScoreCrawler: number
  botScoreBrowser: number
  botScoreUnknown: number
}

interface ApiResult<T> {
  data?: T
  error?: unknown
  response: Response
}

/** 后端统一错误体（契约 C5.2）：`{"error":{"code","message","field?","capability?"}}` */
interface ErrorEnvelope {
  error?: { code?: string; message?: string; field?: string; capability?: string }
}

function messageOf(error: unknown, status: number): string {
  const err = (error as ErrorEnvelope | undefined)?.error
  if (err?.message) {
    // 字段级错误把字段名带上，用户能直接知道改哪一格（C3.3）
    return err.field ? `${err.message}（${err.field}）` : err.message
  }
  if (status === 404) return '这个对象已经不存在了，刷新列表后再试'
  return `请求失败（${status}）`
}

/** 统一解包：非 2xx 时抛出后端 `error.message`，组件里 try/catch 即可。 */
export async function unwrap<T>(p: Promise<ApiResult<T>>): Promise<T> {
  const { data, error, response } = await p
  if (!response.ok || error) {
    throw new Error(messageOf(error, response.status))
  }
  return data as T
}

/** 没有进 openapi.json 的已上线接口（ACME / 探活）走同一套鉴权与错误口径。 */
async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await fetch(`${consoleBase}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  if (resp.status === 401) redirectToLogin()
  const body = await resp.json().catch(() => null)
  if (!resp.ok) {
    throw new Error(messageOf(body, resp.status))
  }
  return body as T
}

export const api = {
  // 认证
  login: (body: LoginRequest) =>
    unwrap(
      client.POST('/api/auth/login', { body }).then((r) => {
        if (r.data?.token) sessionToken.set(r.data.token)
        return r
      }),
    ),
  logout: () => unwrap(client.POST('/api/auth/logout')).finally(() => sessionToken.clear()),
  me: () => unwrap(client.GET('/api/auth/me')),
  /** 会话探测：永远 200，用它避免未登录时打 /me 留下红色 401（#27） */
  sessionProbe: () => unwrap(client.GET('/api/auth/session')),
  setAvatar: (dataUrl: string) => unwrap(client.PUT('/api/auth/avatar', { body: { dataUrl } })),
  clearAvatar: () => unwrap(client.DELETE('/api/auth/avatar')),
  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    unwrap(client.POST('/api/auth/password', { body: body as never })),

  // 站点
  listSites: () => unwrap(client.GET('/api/sites')),
  getSite: (id: number) => unwrap(client.GET('/api/sites/{id}', { params: { path: { id } } })),
  createSite: (body: SiteInput) => unwrap(client.POST('/api/sites', { body })),
  updateSite: (id: number, body: SiteInput) =>
    unwrap(client.PUT('/api/sites/{id}', { params: { path: { id } }, body })),
  deleteSite: (id: number) => unwrap(client.DELETE('/api/sites/{id}', { params: { path: { id } } })),
  siteReadiness: (id: number) =>
    unwrap(client.GET('/api/sites/{id}/readiness', { params: { path: { id } } })),

  // 规则
  listRules: () => unwrap(client.GET('/api/rules')),
  createRule: (body: RuleInput) => unwrap(client.POST('/api/rules', { body })),
  reorderRules: (ids: number[]) =>
    unwrap(client.PUT('/api/rules/order', { body: ids as never })),
  updateRule: (id: number, body: RuleInput) =>
    unwrap(client.PUT('/api/rules/{id}', { params: { path: { id } }, body })),
  deleteRule: (id: number) => unwrap(client.DELETE('/api/rules/{id}', { params: { path: { id } } })),

  // 封禁
  listBans: () => unwrap(client.GET('/api/bans')),
  createBan: (body: BanInput) => unwrap(client.POST('/api/bans', { body })),
  deleteBan: (id: number) => unwrap(client.DELETE('/api/bans/{id}', { params: { path: { id } } })),
  checkBan: (ip: string) => unwrap(client.GET('/api/bans/check', { params: { query: { ip } } })),

  // 流量与统计
  listLogs: (query: {
    minutes?: number
    limit?: number
    status?: number
    host?: string
    ip?: string
    path?: string
    site_id?: number
  }) => unwrap(client.GET('/api/traffic/logs', { params: { query } })),
  trafficDetail: (id: number) =>
    unwrap(client.GET('/api/traffic/{id}/detail', { params: { path: { id } } })),
  wsSessions: () => unwrap(client.GET('/api/ws/sessions')),
  overview: (minutes = 60) =>
    unwrap(client.GET('/api/stats/overview', { params: { query: { minutes } } })),
  listTrafficIps: (query: { minutes?: number; site_id?: number; limit?: number }) =>
    unwrap(client.GET('/api/traffic/ips', { params: { query } })),
  statsSeries: (minutes = 60, siteId?: number) =>
    unwrap(
      client.GET('/api/stats/series', {
        params: { query: siteId == null ? { minutes } : { minutes, site_id: siteId } },
      }),
    ),

  // 证书
  listCerts: () => unwrap(client.GET('/api/certs')),
  uploadCert: (body: { domain: string; altNames: string[]; certPem: string; keyPem: string }) =>
    unwrap(client.POST('/api/certs', { body: body as never })),
  selfSigned: (body: { domain: string; altNames: string[]; days: number }) =>
    unwrap(client.POST('/api/certs/self-signed', { body })),
  deleteCert: (id: number) => unwrap(client.DELETE('/api/certs/{id}', { params: { path: { id } } })),
  /** ACME HTTP-01 签发：发起点是异步任务，用 acmeStatus 查进度（没有到期自动续期） */
  acmeIssue: (body: { domain: string; email: string; directoryUrl?: string }) =>
    apiFetch<{ state: string; message?: string }>('/api/certs/acme', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  acmeStatus: () =>
    apiFetch<{ state: string; domain: string; message: string; ts: number }>('/api/certs/acme'),

  // 账号与密钥
  listUsers: () => unwrap(client.GET('/api/users')),
  createUser: (body: UserInput) => unwrap(client.POST('/api/users', { body })),
  updateUser: (id: number, body: { password?: string; role?: string }) =>
    unwrap(client.PUT('/api/users/{id}', { params: { path: { id } }, body: body as never })),
  deleteUser: (id: number) => unwrap(client.DELETE('/api/users/{id}', { params: { path: { id } } })),

  listApiKeys: () => unwrap(client.GET('/api/api-keys')),
  createApiKey: (body: { name: string; scopes: string[]; expiresInDays?: number }) =>
    unwrap(client.POST('/api/api-keys', { body: body as never })),
  deleteApiKey: (id: number) =>
    unwrap(client.DELETE('/api/api-keys/{id}', { params: { path: { id } } })),

  // 设置与系统
  getSettings: () => unwrap<Record<string, unknown>>(client.GET('/api/settings')),
  putSettings: (body: Record<string, unknown>) =>
    unwrap<Record<string, unknown>>(client.PUT('/api/settings', { body: body as never })),
  replayTraffic: (id: number) =>
    unwrap(client.POST('/api/traffic/{id}/replay', { params: { path: { id } } })),
  listFiles: (path = '') =>
    unwrap(client.GET('/api/files', { params: { query: path ? { path } : {} } })),
  createDir: (path: string) => unwrap(client.POST('/api/files', { body: { path } })),
  deleteFile: (path: string) =>
    unwrap(client.DELETE('/api/files', { params: { query: { path } } })),
  uploadFile: async (dir: string, file: File) => {
    const query = new URLSearchParams({ name: file.name })
    if (dir) query.set('path', dir)
    const resp = await fetch(`${consoleBase}/api/files/content?${query}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: file,
    })
    if (!resp.ok) {
      const err = await resp.json().catch(() => null)
      throw new Error(err?.error?.message ?? `上传失败（${resp.status}）`)
    }
  },
  downloadUrl: (path: string) =>
    `${consoleBase}/api/files/content?path=${encodeURIComponent(path)}`,
  listPages: () => unwrap(client.GET('/api/pages')),
  getPage: (id: number) => unwrap(client.GET('/api/pages/{id}', { params: { path: { id } } })),
  createPage: (body: PageInput) => unwrap(client.POST('/api/pages', { body })),
  updatePage: (id: number, body: PageInput) =>
    unwrap(client.PUT('/api/pages/{id}', { params: { path: { id } }, body })),
  deletePage: (id: number) => unwrap(client.DELETE('/api/pages/{id}', { params: { path: { id } } })),
  clearCache: () => unwrap(client.POST('/api/cache/clear')),
  reloadGeo: () => unwrap(client.POST('/api/geo/reload')),
  systemInfo: () => unwrap(client.GET('/api/system/info')),
  /** 公开探活接口 `/_console/health`：只用它驱动侧栏运行态，探不到就不显示 */
  probeHealth: () => apiFetch<{ ok: boolean; version?: string }>('/health'),
}
