/**
 * v0.11.4：控制台内置使用文档。
 *
 * 为什么放前端而不是外链：部署环境常常没有外网，运维在控制台里
 * 就能查到「怎么建站点 / 怎么配 WAF / 怎么填 OTA 地址」最省事。
 * 内容按主题分组，中英各一份，渲染层只负责排版。
 */

export interface DocSection {
  id: string;
  title: string;
  /** 段落（支持行内 `code` 标记，渲染层做轻量解析） */
  paragraphs?: string[];
  /** 步骤列表 */
  steps?: string[];
  /** 键值说明（参数 / 含义） */
  table?: Array<{ key: string; desc: string }>;
  /** 代码块 */
  code?: string;
}

export interface DocGroup {
  id: string;
  title: string;
  sections: DocSection[];
}

const ZH: DocGroup[] = [
  {
    id: 'start',
    title: '快速开始',
    sections: [
      {
        id: 'start-flow',
        title: '接入流程',
        steps: [
          '在「站点」里新增站点：填上游地址（源站域名或 IP:端口），选择监听端口。',
          '客户端把代理指向本机的监听端口（或按站点域名走 DNS）。',
          '在「流量」页确认请求已进来，能看到方法、路径、状态码与身份。',
          '需要改写时到「规则」页新建规则：匹配条件 + 动作（拦截 / 改写 / Mock）。',
          '需要按用户下发策略时到「策略」页，从流量或模板生成。',
        ],
      },
      {
        id: 'start-ports',
        title: '端口与 HTTPS',
        paragraphs: [
          '站点监听端口在「站点 → 端口」里管理；入站 TLS 证书可在同一处上传或由 ACME 自动签发。',
          '反向代理到控制台时，务必把 `trustedProxies` 配成反代地址，否则客户端 IP 会全部变成反代 IP，IP 封禁与 WAF 地域判定都会失真。',
        ],
      },
    ],
  },
  {
    id: 'traffic',
    title: '流量与身份',
    sections: [
      {
        id: 'traffic-identity',
        title: '身份识别',
        paragraphs: [
          '身份按优先级合并：用户名 > uid（accountKey）> 设备号。登录响应里的用户名与 uid 会建档，后续只带 uid 的业务请求（日志上报、锁屏轮询、登出）会按 uid 反查会话表补上真人。',
          '如果某条流量只显示 `uid …`，说明该 uid 还没有建档（从未捕获到登录响应），属于数据缺失而非识别失败。',
        ],
      },
      {
        id: 'traffic-replay',
        title: '重放与生成规则',
        paragraphs: [
          '详情抽屉里「重放」可以改请求头 / 请求体后重新发一次；「生成规则」会把当前请求的方法、路径、响应体预填到规则编辑器，确认后保存即可。',
        ],
      },
    ],
  },
  {
    id: 'rules',
    title: '规则引擎',
    sections: [
      {
        id: 'rules-match',
        title: '匹配条件',
        paragraphs: [
          '匹配路径不带前导斜杠，支持精确与前缀；条件可组合方法、状态码、请求头、请求体关键词。',
          '多个规则按优先级顺序执行，命中即按动作处置；响应改写类规则在收到上游响应后执行。',
        ],
      },
      {
        id: 'rules-actions',
        title: '动作类型',
        table: [
          { key: 'block', desc: '直接拦截：断连或返回指定状态码' },
          { key: 'mock', desc: '不请求上游，直接返回自定义响应体' },
          { key: 'rewrite', desc: '改写请求 / 响应（JSON 路径、头部、状态码）' },
        ],
      },
    ],
  },
  {
    id: 'waf',
    title: 'WAF 与反爬',
    sections: [
      {
        id: 'waf-geo',
        title: '地域黑白名单',
        paragraphs: [
          '白名单默认是「仅允许」模式：只放行名单内的国家 / IP 段，其余一律拦截。这是最符合「只允许中国访问」直觉的语义。',
          '如果需要白名单只做「豁免」（命中者跳过后续拦截，其余照常走规则链），在 WAF 设置里切换到「豁免」模式。',
          '私网地址、管理员会话 IP、`wafTrustedIps` 永远豁免，不会把自己锁在外面。',
        ],
      },
      {
        id: 'waf-antibot',
        title: '智能反爬',
        paragraphs: [
          '爬虫度按多维加权：响应码、响应体特征、请求路径/头、UA 信誉、同 IP 行为、IDC 归属、地理偏离。',
          '非正常业务状态码（404、403、401 等 4xx）会加分；5xx 不加分——服务端错误通常是自己的问题，不能算到访客头上。反爬拦截码（999/521/530）单独给高分。',
          '所有阈值、权重、状态码分值都在「设置 → 智能反爬」里调整；开启「自动封禁」后，窗口内达标次数够才封 IP（单次高分不封，防误杀），同一网段内被封 IP 数达标时封整段。',
          '本机、私网与管理员会话 IP 永不自动封禁。封禁结果在「设置 → IP 封禁」里查看与解除。',
        ],
      },
    ],
  },
  {
    id: 'api',
    title: 'API 与集成',
    sections: [
      {
        id: 'api-key',
        title: 'API 密钥',
        steps: [
          '设置 → API 密钥 → 新建密钥，勾选需要的权限位（sessions / traffic / policy 读写）。',
          '完整密钥只在创建时显示一次，请立即保存。',
          '调用方在请求头带 `Authorization: Bearer npk_…` 访问 `/api/v1`。',
          '停用只影响新请求；删除不可恢复。',
        ],
        code: `curl -H "Authorization: Bearer npk_xxx" \\
  https://your-host/_console/api/v1/me`,
      },
      {
        id: 'api-scopes',
        title: '权限位',
        paragraphs: [
          '权限按「资源:动作」拆分，共 18 个，按组勾选。已有密钥可以随时改权限，不用删了重建。',
          '支持通配：`traffic:*` = 该资源全部动作，`*` = 全部权限（慎用）。',
        ],
        table: [
          { key: 'sessions:read / write', desc: '会话查询、封禁、踢下线' },
          { key: 'traffic:read', desc: '流量列表与单条记录（不含正文）' },
          { key: 'traffic:raw', desc: '请求 / 响应头与正文原文，含用户数据' },
          { key: 'stats:read', desc: '概览统计：请求量、状态码、流量消耗、Top 路径' },
          { key: 'rules:read / write', desc: '规则列表；启用 / 停用（不提供删除）' },
          { key: 'ipban:read / write', desc: '封禁列表；新增 / 解封，支持 CIDR 网段' },
          { key: 'waf:read / write', desc: 'WAF 名单读取；启用 / 停用单条规则' },
          { key: 'sites:read / plugins:read', desc: '站点与插件清单（只读）' },
          { key: 'audit:read / config:read / system:read', desc: '审计日志、非敏感配置、版本与运行时长' },
          { key: 'policy:read / write', desc: '用户策略读取与下发（ygk-query 联动）' },
        ],
      },
    ],
  },
  {
    id: 'plugins',
    title: '插件',
    sections: [
      {
        id: 'plugins-model',
        title: '插件模型',
        paragraphs: [
          '插件由三样东西驱动：**hook**（业务主流程上的固定切点）、**event**（插件之间的一对多广播）、**UI binder**（声明式描述配置表单，前端统一渲染）。',
          '除 `identity.boeyu` 外全部**内嵌**：能力实现就在仓库里，随升级包一起分发，不依赖外部包或动态 require，升级结果可预测。boeyu 绑定特定客户端报文结构，保持独立维护。',
          '插件只做增强与观测，不参与转发决策；任何一个插件抛错都被内核隔离，绝不影响请求。',
        ],
      },
      {
        id: 'plugins-hooks',
        title: '切点与事件',
        table: [
          { key: 'request:before', desc: '请求进入代理、尚未转发前' },
          { key: 'response:after', desc: '上游响应返回后' },
          { key: 'traffic:recorded', desc: '流量落库后（含 WAF 命中、站点名、爬虫标签）' },
          { key: 'crawler:scored', desc: '爬虫度评分完成（分数、标签）' },
          { key: 'ban:applied', desc: 'IP 或网段封禁落地（手工与自动走同一路径）' },
          { key: 'identity:login', desc: '控制台 / 协议登录成功' },
        ],
        paragraphs: [
          '事件命名约定 `域:动作`，如 `ban:applied`、`plugin:toggled`、`kernel:ready`。内核保留最近 50 条事件用于排障。',
          '「设置 → 插件」底部的**插件内核**面板能看到切点挂载、打点计数与最近事件——插件到底跑没跑，看打点就知道，不用翻日志。',
        ],
      },
      {
        id: 'plugins-list',
        title: '插件清单',
        table: [
          { key: 'dns.cloudflare', desc: '内嵌 · 管理 A 记录、为 ACME 写 TXT 记录' },
          { key: 'cert.letsencrypt', desc: '内嵌 · DNS-01 签发与自动续期' },
          { key: 'security.ipban', desc: '内嵌 · IP / CIDR 封禁与到期失效' },
          { key: 'gateway.multisite', desc: '内嵌 · 多站点路由与默认上游' },
          { key: 'security.waf', desc: '内嵌 · 地域黑白名单与规则链' },
          { key: 'security.crawler', desc: '内嵌 · 爬虫度评分与自动封禁' },
          { key: 'identity.boeyu', desc: '外部协议 · 从登录 / 策略响应解析身份' },
        ],
      },
      {
        id: 'plugins-dev',
        title: '新增一个插件',
        steps: [
          '在 `packages/server/src/plugins/builtin/index.ts` 里加一个模块：元信息 + `defaultConfig` + `ui: bindUi([...])`。',
          "需要挂切点就写 `hooks: { 'traffic:recorded': (ctx, api) => { api.bump('my:hit'); } }`。",
          '需要订阅事件就写 `listens: [...]`，需要广播就 `api.emit(\'域:动作\', payload)`。',
          '插件清单、配置表单、内核快照会自动生成，前端不用改——「设置 → 插件」直接出现新卡片。',
        ],
      },
    ],
  },
  {
    id: 'ops',
    title: '运维与升级',
    sections: [
      {
        id: 'ops-ota',
        title: '应用内 OTA',
        paragraphs: [
          '「设置 → 网络与 HTTPS → 完整更新 URL」填**目录地址**，不是文件名：',
        ],
        code: `https://example.com/ota/v0.11.4-rc.1`,
        steps: [
          '地址必须是 https（http 需设置 OTA_ALLOW_HTTP=1）。',
          'query 只允许 `?sharecode=xxx` 一个参数，不能有 # 片段。',
          '填好后到「关于 → 检查更新 / 立即更新」。',
          '≤ v0.11.0 的旧实例需要一次性配置 OTA_SIGN_PUBKEY 并重启。',
        ],
      },
      {
        id: 'ops-backup',
        title: '备份与恢复',
        paragraphs: [
          'SQLite 数据库文件在 `packages/server/prisma/data/`，备份时连 `-wal` / `-shm` 一起复制，或先停服务再复制。',
          '「设置 → 配置」支持加密导出 / 导入配置；「统计」页可清理流量、会话、审计等历史数据。',
        ],
      },
    ],
  },
];

const EN: DocGroup[] = [
  {
    id: 'start',
    title: 'Getting started',
    sections: [
      {
        id: 'start-flow',
        title: 'Setup flow',
        steps: [
          'Add a site: set the upstream (origin host or IP:port) and a listening port.',
          'Point the client proxy at the listening port (or route DNS to this host).',
          'Open Traffic and confirm requests arrive with method, path, status and identity.',
          'Create rules on the Rules page: match conditions + action (block / rewrite / mock).',
          'Use Strategy to push per-user policies generated from traffic or templates.',
        ],
      },
      {
        id: 'start-ports',
        title: 'Ports and HTTPS',
        paragraphs: [
          'Listening ports live under Site → Ports; inbound TLS certificates can be uploaded there or issued via ACME.',
          'When running behind a reverse proxy, set `trustedProxies` to the proxy address — otherwise every client IP collapses into the proxy IP and IP bans / geo rules become meaningless.',
        ],
      },
    ],
  },
  {
    id: 'traffic',
    title: 'Traffic and identity',
    sections: [
      {
        id: 'traffic-identity',
        title: 'Identity resolution',
        paragraphs: [
          'Identity is merged by priority: user name > uid (accountKey) > device key. Login responses create the record; later uid-only requests (log upload, lock-screen polling, logout) look the real user up from the session table.',
          'If a row shows only `uid …`, that uid was never recorded (no login response captured) — missing data rather than a resolution failure.',
        ],
      },
      {
        id: 'traffic-replay',
        title: 'Replay and rule generation',
        paragraphs: [
          'Replay lets you edit headers / body and resend. Generate rule prefills method, path and response body into the rule editor.',
        ],
      },
    ],
  },
  {
    id: 'rules',
    title: 'Rule engine',
    sections: [
      {
        id: 'rules-match',
        title: 'Match conditions',
        paragraphs: [
          'Paths are matched without the leading slash; exact and prefix modes are supported. Conditions can combine method, status, headers and body keywords.',
          'Rules run in priority order; the first hit wins. Response rewrites run after the upstream response arrives.',
        ],
      },
      {
        id: 'rules-actions',
        title: 'Actions',
        table: [
          { key: 'block', desc: 'Block: drop the connection or return a status code' },
          { key: 'mock', desc: 'Skip upstream and return a custom body' },
          { key: 'rewrite', desc: 'Rewrite request / response (JSON path, headers, status)' },
        ],
      },
    ],
  },
  {
    id: 'waf',
    title: 'WAF and anti-bot',
    sections: [
      {
        id: 'waf-geo',
        title: 'Geo allow / deny lists',
        paragraphs: [
          'The whitelist defaults to "allow-only": only listed countries / CIDRs pass, everything else is blocked.',
          'Switch to "exempt" mode if the whitelist should merely bypass later checks.',
          'Private addresses, admin session IPs and `wafTrustedIps` are always exempt.',
        ],
      },
      {
        id: 'waf-antibot',
        title: 'Smart anti-bot',
        paragraphs: [
          'Crawler score is weighted across status code, body tokens, path/header, UA reputation, per-IP behaviour, IDC ownership and geo deviation.',
          'Abnormal business status codes (404, 403, 401 and other 4xx) add score; 5xx never does — server errors are our fault, not the visitor\u2019s. Anti-bot statuses (999/521/530) score highest.',
          'All thresholds, weights and status points live under Settings → Anti-bot. With auto-ban on, an IP is banned only after enough hits inside the window (a single high score never bans, to avoid false positives), and a whole CIDR is banned once enough IPs in it are banned.',
          'Local, private and admin-session IPs are never auto-banned. Results are listed and revoked under Settings → IP bans.',
        ],
      },
    ],
  },
  {
    id: 'api',
    title: 'API and integrations',
    sections: [
      {
        id: 'api-key',
        title: 'API keys',
        steps: [
          'Settings → API Keys → New key, pick the scopes you need.',
          'The full key is shown once — save it immediately.',
          'Callers send `Authorization: Bearer npk_…` to `/api/v1`.',
          'Disabling only affects new requests; deletion is permanent.',
        ],
        code: `curl -H "Authorization: Bearer npk_xxx" \\
  https://your-host/_console/api/v1/me`,
      },
      {
        id: 'api-scopes',
        title: 'Scopes',
        paragraphs: [
          'Scopes are split as `resource:action` — 18 in total, grouped in the UI. Existing keys can be re-scoped at any time, no need to revoke and recreate.',
          'Wildcards are accepted: `traffic:*` = every action of that resource, `*` = everything (use with care).',
        ],
        table: [
          { key: 'sessions:read / write', desc: 'List sessions, ban, kick' },
          { key: 'traffic:read', desc: 'Traffic list and single record (no bodies)' },
          { key: 'traffic:raw', desc: 'Request / response headers and bodies — contains user data' },
          { key: 'stats:read', desc: 'Overview stats: volume, statuses, bandwidth, top paths' },
          { key: 'rules:read / write', desc: 'List rules; enable / disable (no delete)' },
          { key: 'ipban:read / write', desc: 'Ban list; ban / unban, CIDR supported' },
          { key: 'waf:read / write', desc: 'Read WAF lists; enable / disable a rule' },
          { key: 'sites:read / plugins:read', desc: 'Site and plugin inventory (read-only)' },
          { key: 'audit:read / config:read / system:read', desc: 'Audit log, non-secret config, version and uptime' },
          { key: 'policy:read / write', desc: 'Read and push user policies (ygk-query)' },
        ],
      },
    ],
  },
  {
    id: 'plugins',
    title: 'Plugins',
    sections: [
      {
        id: 'plugins-model',
        title: 'Plugin model',
        paragraphs: [
          'Plugins are driven by three things: **hooks** (fixed cut points on the main flow), **events** (one-to-many broadcast between plugins) and **UI binders** (declarative config forms rendered uniformly by the console).',
          'Everything except `identity.boeyu` is **built in**: the implementation lives in this repository and ships with the OTA package — no external packages, no dynamic require, so upgrades stay predictable. boeyu stays separate because it is bound to a specific client wire format.',
          'Plugins only enhance and observe; they never take part in forwarding decisions. Any plugin error is isolated by the kernel and can never break a request.',
        ],
      },
      {
        id: 'plugins-hooks',
        title: 'Hook points and events',
        table: [
          { key: 'request:before', desc: 'Request entered the proxy, not forwarded yet' },
          { key: 'response:after', desc: 'Upstream response received' },
          { key: 'traffic:recorded', desc: 'Traffic persisted (WAF hit, site name, crawler label)' },
          { key: 'crawler:scored', desc: 'Crawler score computed (score, label)' },
          { key: 'ban:applied', desc: 'IP or CIDR ban applied (manual and automatic share one path)' },
          { key: 'identity:login', desc: 'Console / protocol login succeeded' },
        ],
        paragraphs: [
          'Events are named `domain:action`, e.g. `ban:applied`, `plugin:toggled`, `kernel:ready`. The kernel keeps the latest 50 events for troubleshooting.',
          'The **Plugin kernel** panel at the bottom of Settings → Plugins shows hook bindings, counters and recent events — you can tell whether a plugin actually ran without reading logs.',
        ],
      },
      {
        id: 'plugins-list',
        title: 'Plugin inventory',
        table: [
          { key: 'dns.cloudflare', desc: 'Built-in · manage A records, write ACME TXT records' },
          { key: 'cert.letsencrypt', desc: 'Built-in · DNS-01 issuance and auto renewal' },
          { key: 'security.ipban', desc: 'Built-in · IP / CIDR bans with expiry' },
          { key: 'gateway.multisite', desc: 'Built-in · multi-site routing and default upstream' },
          { key: 'security.waf', desc: 'Built-in · geo allow/deny lists and rule chain' },
          { key: 'security.crawler', desc: 'Built-in · crawler scoring and auto-ban' },
          { key: 'identity.boeyu', desc: 'External · parse identity from login / policy responses' },
        ],
      },
      {
        id: 'plugins-dev',
        title: 'Adding a plugin',
        steps: [
          'Add a module in `packages/server/src/plugins/builtin/index.ts`: metadata + `defaultConfig` + `ui: bindUi([...])`.',
          "To bind a cut point, add `hooks: { 'traffic:recorded': (ctx, api) => { api.bump('my:hit'); } }`.",
          'To subscribe, declare `listens: [...]`; to broadcast, call `api.emit(\'domain:action\', payload)`.',
          'Inventory, config form and kernel snapshot are generated automatically — no frontend change, the card just appears under Settings → Plugins.',
        ],
      },
    ],
  },
  {
    id: 'ops',
    title: 'Operations',
    sections: [
      {
        id: 'ops-ota',
        title: 'In-app OTA',
        paragraphs: ['Fill a directory URL (not a file name) in Settings → Network & HTTPS → Full update URL:'],
        code: `https://example.com/ota/v0.11.4-rc.1`,
        steps: [
          'Must be https (set OTA_ALLOW_HTTP=1 for http).',
          'Only `?sharecode=xxx` is allowed in the query; no `#` fragment.',
          'Then go to About → Check update / Update now.',
          'Instances ≤ v0.11.0 need OTA_SIGN_PUBKEY configured once and a restart.',
        ],
      },
      {
        id: 'ops-backup',
        title: 'Backup and restore',
        paragraphs: [
          'The SQLite file lives in `packages/server/prisma/data/`. Copy `-wal` / `-shm` together, or stop the service first.',
          'Settings → Config supports encrypted export / import; Stats can purge traffic, sessions and audit history.',
        ],
      },
    ],
  },
];

export const DOC_GROUPS: Record<'zh' | 'en', DocGroup[]> = { zh: ZH, en: EN };
