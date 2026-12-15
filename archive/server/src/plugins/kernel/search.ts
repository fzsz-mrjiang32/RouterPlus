/**
 * 插件搜索提供者（searchProvider）契约 —— v1.0.1。
 *
 * 为什么需要：控制台的全局搜索原本只索引「页面 + 规则 + Workers + Pages + 站点 + 文件」，
 * 这些都是内核知道的数据。但插件掌握的资源（爬虫标记路径、DNS 记录、策略模板……）
 * 内核一概不知，写死在搜索里等于每加一个插件就要改一次搜索代码。
 *
 * 所以把搜索做成**插件可扩展点**：插件声明一个 `search` 方法，
 * 内核在收到搜索请求时聚合所有「已启用插件」的结果，统一返回给前端。
 *
 * 设计约束：
 * - **只读**：searchProvider 不允许有副作用（不写库、不发外部请求的写操作）；
 * - **必须限流**：内核按 provider 逐个调用并带超时，单个插件慢不能拖垮整个搜索；
 * - **必须自限**：provider 自己按 `limit` 截断，内核不会替你分页；
 * - **失败静默**：任一插件抛错只丢该插件的结果，不影响其它分组。
 */

/** 一条搜索命中 */
export interface SearchHit {
  /** 稳定 id（同一资源重复搜索应返回相同值，用于前端去重与 key） */
  id: string;
  /** 主标题（用户看到的第一行） */
  title: string;
  /** 副标题：路径 / 备注 / 类型说明 */
  subtitle?: string;
  /** 点击后跳转的控制台路径（含 query），如 `/routing?tab=waf` */
  to: string;
  /** 额外的可匹配文本（不展示，只参与关键词命中，如备注、别名） */
  extra?: string;
}

/**
 * 交给 provider 的受限上下文。
 *
 * 内置插件与本仓库同信任级（同仓库代码、随 OTA 一起分发），所以直接给 Prisma 客户端；
 * 但**只承诺读**：契约要求 provider 不得写入，内核不做运行时拦截（拦截要包一层代理，
 * 收益不抵复杂度）。外部协议插件不内嵌实现，天然不会注册 searchProvider。
 */
export interface SearchContext {
  /** 只读查询用：`db.crawlerPathMark.findMany(...)` 之类 */
  db: {
    crawlerPathMark: { findMany: (args: unknown) => Promise<unknown[]> };
    [model: string]: unknown;
  };
}

/** 插件搜索提供者 */
export interface SearchProvider {
  /** 分组 id，与插件 id 不同：一个插件可以提供多个分组 */
  group: string;
  /** 分组展示名（中文，前端直接显示） */
  label: string;
  /** 分组优先级：数值越小越靠前（内核基础资源用 0–50，插件建议 100+） */
  weight?: number;
  /**
   * 执行检索。
   * @param query 已 trim + 小写的关键词（provider 不必再做归一化）
   * @param limit 本 provider 最多返回多少条
   * @param ctx 受限上下文（只读查询）
   */
  search(query: string, limit: number, ctx: SearchContext): Promise<SearchHit[]> | SearchHit[];
}

/** 单次搜索里，每个 provider 的超时（毫秒）：慢插件不能拖住整个面板 */
export const SEARCH_PROVIDER_TIMEOUT_MS = 800;
/** 单次搜索里，每个 provider 的默认返回上限 */
export const SEARCH_PROVIDER_LIMIT = 8;
