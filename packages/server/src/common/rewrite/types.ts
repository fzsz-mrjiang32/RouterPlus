/**
 * 改写引擎公共类型。
 *
 * 所有配置都来自数据库里的 JSON 文本（SQLite 无 Json 类型），
 * 读取边界统一用 parseStringArray / parseStringMap / fromJsonText 转成这里的类型。
 */

/** 改写上下文：请求期快照 + 可变变量表 */
export interface RewriteContext {
  /** 经过可信代理判定的客户端 IP；无则为 null */
  clientIp: string | null;
  /** 大写 HTTP 方法 */
  method: string;
  /** 归一化后的路径（无前后斜杠） */
  path: string;
  /** query 字符串或一层键值对（代理侧是键值对，replay 侧可能是原串） */
  query: Record<string, string | string[]> | string;
  /** 入站请求头（小写 key） */
  reqHeaders: Record<string, string>;
  /** 上游响应头（小写 key） */
  resHeaders: Record<string, string>;
  /** 响应体文本（二进制调用方不应触发改写） */
  resBody: string;
  /** 身份信息（来自身份模块） */
  user: Record<string, unknown> | null;
  /** {{local.*}} 变量表，步骤之间共享 */
  vars: Record<string, string>;
}

/** 正则配置：pattern 与 flags 必须经过 safeRegExp 才可编译 */
export interface RegexRewriteConfig {
  pattern: string;
  flags?: string;
  replacement: string;
}

/** 头改写的公共配置 */
export interface HeaderRewriteConfig {
  /** FULL=整体替换；JSON_PATH=对 target 头做 JSON 点路径覆写；REGEX=对 target 头做正则替换 */
  mode: 'FULL' | 'JSON_PATH' | 'REGEX';
  /** JSON_PATH / REGEX 模式下的目标头名（大小写不敏感） */
  target?: string;
  /** FULL 模式的新头集合 */
  full?: Record<string, string>;
  /** JSON_PATH 模式：{ '点路径': 值 } */
  jsonPath?: Record<string, unknown>;
  /** REGEX 模式配置 */
  regex?: RegexRewriteConfig;
  /** 通用删除列表（大小写不敏感） */
  remove?: string[];
}

/** 响应头改写配置 */
export type ResHeaderConfig = HeaderRewriteConfig;

/** 请求头改写配置 */
export type ReqHeaderConfig = HeaderRewriteConfig;

/** 改写模式：决定一条规则实际跑哪些能力。AUTO 为新增默认（按字段非空自动判断） */
export type RewriteMode = 'AUTO' | 'LEGACY' | 'HEADERS' | 'STEPS';

/** 线性改写步骤；无循环、无跳转 */
export type RewriteStep =
  | { op: 'setHeader'; dir: 'req' | 'res'; name: string; value: string }
  | { op: 'removeHeader'; dir: 'req' | 'res'; name: string }
  | { op: 'jsonPath'; path: string; value: unknown }
  | { op: 'regex'; dir: 'req' | 'res'; target: string; pattern: string; flags?: string; replacement: string }
  | { op: 'setVar'; name: string; value: string }
  | { op: 'delay'; ms: number }
  /** JS 脚本步骤：在 vm 沙箱里执行，phase 决定在请求期还是响应期跑 */
  | { op: 'script'; phase: 'req' | 'res'; code: string };

/** runRewriteSteps 操作的可变工作集 */
export interface RewriteWorkspace {
  reqHeaders: Record<string, string>;
  resHeaders: Record<string, string>;
  /** 响应体文本（代理侧以 Buffer.toString('utf8') 传入） */
  resBodyBuf: string;
  vars: Record<string, string>;
}
