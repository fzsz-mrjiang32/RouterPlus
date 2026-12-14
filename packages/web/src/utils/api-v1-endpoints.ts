/**
 * 机器接口 v1 端点清单（交互式 API 文档数据源，v2.0.0-a14）。
 *
 * 与后端 packages/server/src/api-keys/api-v1.controller.ts 对齐。
 * 手工维护清单而非运行时反射：前端无 NestJS 元数据，且这份清单要带
 * 中文说明/示例参数，比自动反射更适合"给人看 + 直接试"。
 * 改动后端接口时请同步这里（可在 server 加 spec 比对端点集合防漂移）。
 */

export interface ApiV1Endpoint {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** 相对 /api/v1 的路径，:param 为路径参数 */
  path: string;
  /** 分组 */
  group: string;
  /** 所需 scope（null = 无需额外 scope） */
  scope: string | null;
  /** 说明 */
  desc: string;
  /** 路径参数示例 */
  params?: Record<string, string>;
  /** query 参数说明（键=示例值） */
  query?: Record<string, string>;
  /** 请求体示例 JSON（POST/PUT） */
  body?: string;
}

export const API_V1_BASE = '/api/v1';

export const API_V1_ENDPOINTS: ApiV1Endpoint[] = [
  { method: 'GET', path: '/me', group: 'auth', scope: null, desc: '自检：返回当前密钥名称与权限，确认配置是否正确' },

  { method: 'GET', path: '/sessions', group: 'sessions', scope: 'sessions:read', desc: '会话列表', query: { limit: '50', offset: '0' } },
  { method: 'GET', path: '/sessions/:id', group: 'sessions', scope: 'sessions:read', desc: '会话详情', params: { id: '会话ID' } },
  { method: 'GET', path: '/sessions/by-token/:token', group: 'sessions', scope: 'sessions:read', desc: '按 Authorization 令牌反查会话', params: { token: '令牌' } },
  { method: 'POST', path: '/sessions/:id/ban', group: 'sessions', scope: 'sessions:write', desc: '封禁会话', params: { id: '会话ID' }, body: '{\n  "reason": "手动封禁"\n}' },
  { method: 'POST', path: '/sessions/:id/unban', group: 'sessions', scope: 'sessions:write', desc: '解封会话', params: { id: '会话ID' } },
  { method: 'POST', path: '/sessions/:id/revoke', group: 'sessions', scope: 'sessions:write', desc: '踢下线（撤销会话）', params: { id: '会话ID' } },

  { method: 'GET', path: '/traffic', group: 'traffic', scope: 'traffic:read', desc: '流量列表', query: { limit: '50', offset: '0', path: '/api' } },
  { method: 'GET', path: '/traffic/:id', group: 'traffic', scope: 'traffic:read', desc: '流量详情', params: { id: '流量ID' } },
  { method: 'GET', path: '/traffic/:id/raw', group: 'traffic', scope: 'traffic:raw', desc: '原始请求/响应体（二进制按 base64）', params: { id: '流量ID' }, query: { side: 'resp' } },
  { method: 'GET', path: '/stats', group: 'traffic', scope: 'stats:read', desc: '流量统计', query: { range: '24' } },

  { method: 'GET', path: '/users/:user/policy', group: 'policy', scope: 'policy:read', desc: '用户策略', params: { user: '用户标识' } },
  { method: 'PUT', path: '/users/:user/policy', group: 'policy', scope: 'policy:write', desc: '设置用户策略', params: { user: '用户标识' }, body: '{\n  "policy": "allow"\n}' },
  { method: 'DELETE', path: '/users/:user/policy', group: 'policy', scope: 'policy:write', desc: '删除用户策略', params: { user: '用户标识' } },

  { method: 'GET', path: '/rules', group: 'rules', scope: 'rules:read', desc: '规则列表' },
  { method: 'POST', path: '/rules/:id/enabled', group: 'rules', scope: 'rules:write', desc: '启用/停用规则', params: { id: '规则ID' }, body: '{\n  "enabled": true\n}' },

  { method: 'GET', path: '/ip-bans', group: 'ipban', scope: 'ipban:read', desc: 'IP 封禁列表' },
  { method: 'POST', path: '/ip-bans', group: 'ipban', scope: 'ipban:write', desc: '封禁 IP', body: '{\n  "ip": "1.2.3.4",\n  "reason": "恶意请求"\n}' },
  { method: 'DELETE', path: '/ip-bans', group: 'ipban', scope: 'ipban:write', desc: '解封 IP', query: { ip: '1.2.3.4' } },

  { method: 'GET', path: '/waf/rules', group: 'waf', scope: 'waf:read', desc: 'WAF 访问控制规则' },
  { method: 'POST', path: '/waf/rules/:id/enabled', group: 'waf', scope: 'waf:write', desc: '启用/停用 WAF 规则', params: { id: '规则ID' }, body: '{\n  "enabled": true\n}' },

  { method: 'GET', path: '/sites', group: 'sites', scope: 'sites:read', desc: '站点列表' },
  { method: 'GET', path: '/plugins', group: 'plugins', scope: 'plugins:read', desc: '插件列表' },
  { method: 'GET', path: '/audit', group: 'audit', scope: 'audit:read', desc: '审计日志', query: { limit: '50' } },
  { method: 'GET', path: '/config', group: 'config', scope: 'config:read', desc: '当前配置（脱敏）' },
  { method: 'GET', path: '/system', group: 'system', scope: 'system:read', desc: '系统信息（版本/资源占用）' },
];

export const API_V1_GROUPS = [
  { id: 'auth', label: '认证' },
  { id: 'sessions', label: '会话' },
  { id: 'traffic', label: '流量与统计' },
  { id: 'policy', label: '用户策略' },
  { id: 'rules', label: '规则' },
  { id: 'ipban', label: 'IP 封禁' },
  { id: 'waf', label: 'WAF' },
  { id: 'sites', label: '站点' },
  { id: 'plugins', label: '插件' },
  { id: 'audit', label: '审计' },
  { id: 'config', label: '配置' },
  { id: 'system', label: '系统' },
];
