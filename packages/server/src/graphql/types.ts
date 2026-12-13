import { Field, Float, ID, InputType, Int, ObjectType } from '@nestjs/graphql';

@ObjectType('Rule')
export class RuleModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() enabled!: boolean;
  @Field(() => Int) priority!: number;
  @Field(() => String, { nullable: true }) matchMethod?: string | null;
  @Field() matchPath!: string;
  @Field() action!: string;
  @Field(() => Int, { nullable: true }) mockStatus?: number | null;
  @Field(() => String, { nullable: true }) mockBody?: string | null;
  /** JSON 字符串（避免引入额外 scalar 依赖，前端 parse 后编辑） */
  @Field(() => String, { nullable: true }) rewritePatch?: string | null;
  @Field(() => String, { nullable: true }) rewriteJsonPatch?: string | null;
  @Field(() => String, { nullable: true }) rewriteReqBody?: string | null;
  @Field(() => Int, { nullable: true }) delayMs?: number | null;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 作用域：JSON 数组存 siteId；'[]' 表示全局 */
  @Field(() => String, { nullable: true }) scopeSiteIds?: string | null;
  /** LEGACY | HEADERS | STEPS */
  @Field() rewriteMode!: string;
  @Field(() => String, { nullable: true }) rewriteResHeaders?: string | null;
  @Field(() => String, { nullable: true }) rewriteReqHeaders?: string | null;
  @Field(() => String, { nullable: true }) rewriteSteps?: string | null;
  @Field(() => String, { nullable: true }) rewriteVariables?: string | null;
  @Field(() => String, { nullable: true }) ruleGroupId?: string | null;
  @Field() userGroupScope!: string;
  /** silent | reset：drop 动作的断开方式 */
  @Field() dropMode!: string;
  /** redirect 动作的目标（支持 {{var}} 模板） */
  @Field(() => String, { nullable: true }) redirectTo?: string | null;
  /** redirect 动作的状态码，仅 301/302/307/308 */
  @Field(() => Int) redirectStatus!: number;
  /** 响应状态码覆盖，null=不改写 */
  @Field(() => Int, { nullable: true }) overrideStatus?: number | null;
  /** 条件 DSL JSON，'' = 恒真 */
  @Field() condition!: string;
  /** rule-assets 下的响应文件名 */
  @Field(() => String, { nullable: true }) responseFile?: string | null;
  @Field(() => String, { nullable: true }) responseFileType?: string | null;
  @Field() smartContentType!: boolean;
  /** 透传模式：inherit=继承上游源站 URL｜url=指定新 URL（F10.17） */
  @Field() passthroughMode!: string;
  /** url 模式下的新目标 URL */
  @Field() passthroughUrl!: string;
  /** url 模式路径拼法：prefix | custom | fixed */
  @Field() passthroughPathMode!: string;
  /** custom/fixed 模式下的路径前缀/固定路径 */
  @Field() passthroughPathPrefix!: string;
  /** 匹配次数（条件评估命中；F10.19） */
  @Field(() => Int) matchCount!: number;
  /** 执行次数（动作实际执行；被接管/短路不计） */
  @Field(() => Int) execCount!: number;
  /** 最近一次匹配时间 */
  @Field(() => Date, { nullable: true }) lastMatchAt?: Date | null;
  @Field(() => Date) createdAt!: Date;
  @Field(() => Date) updatedAt!: Date;
}

@ObjectType('RuleGroup')
export class RuleGroupModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  /** 组描述 */
  @Field() description!: string;
  /** 颜色标识 #rrggbb */
  @Field() color!: string;
  /** 组内规则默认参数（JSON 文本） */
  @Field() defaultParams!: string;
  /** 排序（F10.7 拖拽排序落库字段） */
  @Field(() => Int) priority!: number;
  /** 组内规则匹配次数合计（resolver 实时求和，不落库；F10.19） */
  @Field(() => Int) matchCountSum!: number;
  /** 组内规则执行次数合计（resolver 实时求和，不落库） */
  @Field(() => Int) execCountSum!: number;
  @Field(() => Date) createdAt!: Date;
}

@ObjectType('UserGroup')
export class UserGroupModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field(() => Date) createdAt!: Date;
}

@ObjectType('BannedIp')
export class BannedIpModel {
  @Field(() => ID) id!: string;
  @Field() ip!: string;
  @Field(() => String, { nullable: true }) reason?: string | null;
  /** 封禁方式：drop=丢弃连接（999）/ status403=返回 403 */
  @Field() method!: string;
  @Field(() => Date) createdAt!: Date;
  @Field(() => Date, { nullable: true }) expiresAt?: Date | null;
}

@ObjectType('AuditLog')
export class AuditLogModel {
  @Field(() => ID) id!: string;
  @Field() action!: string;
  @Field(() => String, { nullable: true }) target?: string | null;
  @Field() operator!: string;
  @Field(() => String, { nullable: true }) sourceIp?: string | null;
  /** 来源 IP 归属（国家/省/市），查不到为空串 */
  @Field() geo!: string;
  @Field() detail!: string;
  @Field(() => Date) createdAt!: Date;
}

@ObjectType('TrafficLog')
export class TrafficLogModel {
  @Field(() => ID) id!: string;
  @Field(() => Date) ts!: Date;
  @Field() method!: string;
  @Field() path!: string;
  /** 入站协议 http/https（v2.0.0-a2；历史行可能为 null） */
  @Field(() => String, { nullable: true }) scheme?: string | null;
  /** 入站 Host 头原值，可能含端口（v2.0.0-a2；历史行可能为 null） */
  @Field(() => String, { nullable: true }) host?: string | null;
  @Field(() => String, { nullable: true }) query?: string | null;
  @Field(() => String) reqHeaders!: string;
  @Field(() => String, { nullable: true }) reqBody?: string | null;
  @Field(() => Int) status!: number;
  @Field(() => String) respHeaders!: string;
  @Field(() => String, { nullable: true }) respBody?: string | null;
  /** v2.0.0-a3：源站侧真实请求/响应（与客户端侧分开；null=未记录，前端隐藏该块） */
  @Field(() => String, { nullable: true }) origReqHeaders?: string | null;
  @Field(() => String, { nullable: true }) origReqBody?: string | null;
  @Field(() => String, { nullable: true }) origRespHeaders?: string | null;
  @Field(() => String, { nullable: true }) origRespBody?: string | null;
  @Field(() => Int) durationMs!: number;
  @Field(() => String, { nullable: true }) matchedRuleId?: string | null;
  /** 命中规则的名称（查询时按 id 解析，规则被删后回落为 id） */
  @Field(() => String, { nullable: true }) matchedRuleName?: string | null;
  /**
   * 地址匹配到的全部规则 + 各自执行状态（JSON 数组字符串）。
   * 每项 { id, name, action, priority, status, reason }，
   * status: applied=已执行 / not_applied=匹配但未执行 / skipped=被早退动作短路。
   */
  @Field(() => String, { nullable: true }) matchedRules?: string | null;
  @Field(() => String, { nullable: true }) upstreamUrl?: string | null;
  @Field(() => String, { nullable: true }) contentType?: string | null;
  @Field() bodyIsBinary!: boolean;
  @Field(() => Int, { nullable: true }) timingRuleMs?: number | null;
  @Field(() => Int, { nullable: true }) timingUpstreamMs?: number | null;
  @Field(() => Int, { nullable: true }) timingBodyMs?: number | null;
  @Field(() => Int, { nullable: true }) reqSize?: number | null;
  @Field(() => Int, { nullable: true }) respSize?: number | null;
  @Field(() => String, { nullable: true }) errorType?: string | null;
  @Field(() => String, { nullable: true }) errorMessage?: string | null;
  @Field(() => String, { nullable: true }) clientIp?: string | null;
  @Field() clientIpGeo!: string;
  @Field(() => String, { nullable: true }) upstreamIp?: string | null;
  @Field(() => Int, { nullable: true }) upstreamPort?: number | null;
  /** 本机监听 IP（v0.9.5 链路卡；入站侧） */
  @Field(() => String, { nullable: true }) listenIp?: string | null;
  /** 本机监听端口（v0.9.5 链路卡；入站侧） */
  @Field(() => Int, { nullable: true }) listenPort?: number | null;
  /** 本机实际出口 IP（v0.9.5 链路卡；代理卡） */
  @Field(() => String, { nullable: true }) egressIp?: string | null;
  /** 本机出口 IP 归属（v0.9.5 链路卡；代理卡） */
  @Field(() => String, { nullable: true }) egressIpGeo?: string | null;
  /** 上游解析 IP 归属（v0.9.5 链路卡；源站卡，修复曾错填上游域名的问题） */
  @Field(() => String, { nullable: true }) upstreamIpGeo?: string | null;
  @Field(() => String, { nullable: true }) httpVersion?: string | null;
  @Field(() => String, { nullable: true }) tlsVersion?: string | null;
  @Field(() => Int, { nullable: true }) timingDnsMs?: number | null;
  @Field(() => Int, { nullable: true }) timingTcpMs?: number | null;
  @Field(() => Int, { nullable: true }) timingTlsMs?: number | null;
  @Field(() => Int, { nullable: true }) timingTtfbMs?: number | null;
  @Field(() => Int, { nullable: true }) timingDownloadMs?: number | null;
  @Field(() => String, { nullable: true }) reqContentType?: string | null;
  @Field(() => String, { nullable: true }) userName?: string | null;
  @Field(() => String, { nullable: true }) accountKey?: string | null;
  @Field(() => String, { nullable: true }) deviceKey?: string | null;
  @Field(() => String, { nullable: true }) tokenHash?: string | null;
  @Field(() => String, { nullable: true }) kind?: string | null;
  @Field(() => String, { nullable: true }) siteId?: string | null;
  @Field(() => String, { nullable: true }) siteName?: string | null;
  /** 备注标记：ip_banned=IP 封禁拦截 */
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 提取到的业务设备号（JSON 文本数组；F10.5） */
  @Field(() => String, { nullable: true }) deviceIds?: string | null;
  /** 客户端入站 TLS 握手耗时（ms；明文入站/取值失败为 null） */
  @Field(() => Int, { nullable: true }) timingInboundTlsMs?: number | null;
  /** 上游是否复用了 keep-alive 连接（v0.11.8；为 true 时 dns/tcp/tls 三列为 0 不代表握手耗时） */
  @Field(() => Boolean, { nullable: true }) connectionReused?: boolean | null;
  /** 匹配且条件通过的规则 id（JSON 文本数组；历史记录为 null=未记录） */
  @Field(() => String, { nullable: true }) hitRuleIds?: string | null;
  /** WAF 访问控制命中说明（JSON 文本 {list,kind,ruleId,method,action,...}；F10.22） */
  @Field(() => String, { nullable: true }) wafHit?: string | null;
  /**
   * v0.11.7：拦截原因（JSON 文本；仅被拦截的行有值）。
   * 由 @ResolveField 按 note / wafHit / errorType 推导，并补封禁原因与规则名。
   */
  @Field(() => String, { nullable: true }) blockReason?: string | null;
  /** 爬虫特征度：以下三项由 @ResolveField 实时计算，不取数据库快照 */
  @Field(() => Int) crawlerScore!: number;
  @Field() crawlerLabel!: string;
  @Field() crawlerHits!: string;
  @Field() crawlerManualFlag!: boolean;
}

/**
 * 会话视图：账号 / deviceKey / 来源 / token(掩码) / 最近活跃 / 状态，
 * 前端"封禁 / 解封 / 本地下线"都以 id 为入参，deviceKey 明文展示（用户明确要求）。
 */
@ObjectType('Session')
export class SessionModel {
  @Field(() => ID) id!: string;
  @Field() accountKey!: string;
  @Field(() => String, { nullable: true }) userName?: string | null;
  @Field(() => String, { nullable: true }) deviceKey?: string | null;
  @Field(() => String, { nullable: true }) token?: string | null;
  @Field() source!: string;
  @Field(() => Date) lastSeenAt!: Date;
  @Field() active!: boolean;
  @Field() banned!: boolean;
  @Field(() => String, { nullable: true }) banReason?: string | null;
  @Field(() => String, { nullable: true }) userGroupId?: string | null;
  @Field(() => Date) createdAt!: Date;
}

/** 设备黑名单条目（deviceKey 明文，便于人工核对） */
@ObjectType('BannedDevice')
export class BannedDeviceModel {
  @Field() deviceKey!: string;
  @Field(() => String, { nullable: true }) reason?: string | null;
  @Field(() => Date) createdAt!: Date;
}

@ObjectType('Config')
export class ConfigModel {
  @Field() upstreamBase!: string;
  @Field(() => Int, { nullable: true }) loginExpiredStatus?: number | null;
  @Field(() => String, { nullable: true }) loginExpiredMessage?: string | null;
  @Field() consolePath!: string;
  @Field() consoleEnabled!: boolean;
  @Field(() => Int) consolePort!: number;
  @Field() defaultProxy!: boolean;
  @Field() theme!: string;
  @Field(() => Int) minErrorSamples!: number;
  /** IP 封禁默认方式：drop / status403 */
  @Field() bannedDefaultMethod!: string;
  /** 封禁范围：user=只封用户/设备（默认）/ userAndIp=连带封禁关联 IP */
  @Field() banScope!: string;
  /** OTA 更新源地址；空串=未配置（关闭在线更新） */
  @Field() otaBaseUrl!: string;
  /** OTA 更新源分享码；空串=不带 sharecode 参数 */
  @Field() otaShareCode!: string;
  /** 完整更新 URL（由 base + sharecode 拼出），供设置页单输入框回填 */
  @Field() otaFullUrl!: string;
  /** 管理 cookie 仅经 HTTPS 传输 */
  @Field() cookieSecure!: boolean;
  /** CORS 来源白名单（逗号分隔）；空串=反射任意 Origin */
  @Field() corsOrigins!: string;
  /** 可信代理白名单（逗号分隔 IP/CIDR） */
  @Field() trustedProxies!: string;
  /** 请求/响应体隐私打码开关（G10 可选开关）：开=落库前打码；关=体明文落库（默认） */
  @Field() maskSensitiveBody!: boolean;

  /** v0.11.1：请求/响应头打码（authorization 等是否变 ***） */
  @Field() maskSensitiveHeaders!: boolean;
  /** WAF 持久受信管理 IP 列表（F10.22）：逗号分隔 IP/CIDR，空串=无 */
  @Field() wafTrustedIps!: string;
  /** v0.11.4 白名单语义：only=仅允许（默认）/ exempt=只豁免 */
  @Field() wafWhitelistMode!: string;
  /** v0.11.4 智能反爬参数（JSON 文本） */
  @Field() crawlerConfig!: string;
  /** deviceId 反查总开关（F10.27）：false=前端入口置灰 */
  @Field() deviceLookupEnabled!: boolean;
  /** 反查查询端点（http/https 绝对地址）；空串=未配置 */
  @Field() deviceLookupUrl!: string;
  /** 参数模板：{deviceId} 占位符替换 */
  @Field() deviceLookupParamTemplate!: string;
  /** 反查协议（F12.3）：'ygk'=协议真对接（默认）；'generic'=既有模板逻辑 */
  @Field() deviceLookupProtocol!: string;
  /** 响应字段映射 JSON 文本；空串=约定默认路径 */
  @Field() deviceLookupUserFields!: string;
  /** 文件管理上传单文件上限（F11.3，字节；1MB–80MB，设置-安全 可调） */
  @Field(() => Int) maxUploadBytes!: number;
  /** 移动端长按拖拽门限（v0.10.4，毫秒；40–600，设置-外观 可调） */
  @Field(() => Int) dragPressMs!: number;
  /** RP++ 默认上游文件夹；空串=内置默认地址 */
  @Field() defaultUpstreamFolder!: string;
  /** RP++ 未匹配站点规则（JSON 文本）；空串=默认转发 */
  @Field() unmatchedSiteRule!: string;
  /** 控件尺寸档位（v1.0.1）：compact / cozy / large，仅前端 CSS 变量使用 */
  @Field() uiDensity!: string;
  /** v2.0.0：是否使用预览版 Rust engine 数据面（默认关闭=走 NestJS 内核） */
  @Field() usePreviewEngine!: boolean;
  /** v2.0.0-a3：数据面引擎档位 */
  @Field() engineTier!: string;
}

/** v2.0.0：预览版 engine 运行状态 */
@ObjectType('EngineStatus')
export class EngineStatusModel {
  @Field() enabled!: boolean;
  @Field() binaryAvailable!: boolean;
  @Field(() => String, { nullable: true }) binaryPath?: string | null;
  @Field() processRunning!: boolean;
  @Field(() => Int, { nullable: true }) processPid?: number | null;
  @Field() healthy!: boolean;
  @Field(() => String, { nullable: true }) version?: string | null;
  @Field(() => Int, { nullable: true }) versionCode?: number | null;
  @Field(() => Int, { nullable: true }) ruleCount?: number | null;
  @Field(() => String, { nullable: true }) upstream?: string | null;
  @Field(() => String, { nullable: true }) stats?: string | null;
  @Field(() => String, { nullable: true }) lastError?: string | null;
  @Field() listenAddr!: string;
  @Field() controlAddr!: string;
  /** v2.0.0-a3：期望档位 / 实际运行档位 / 是否预览 / 是否切换中 */
  @Field() tier!: string;
  @Field() activeTier!: string;
  @Field() preview!: boolean;
  @Field() switching!: boolean;
  @Field(() => [String]) availableTiers!: string[];
}

/** v2.0.0：切换预览引擎的结果 */
@ObjectType('EngineToggleResult')
export class EngineToggleResultModel {
  @Field() enabled!: boolean;
  @Field() healthy!: boolean;
  @Field() rulesSynced!: number;
  @Field(() => String, { nullable: true }) message?: string | null;
}

/** 数据库表占用（设置 → 统计的饼图） */
@ObjectType('DbSizeRow')
export class DbSizeRowModel {
  @Field() name!: string;
  @Field() label!: string;
  @Field(() => Float) bytes!: number;
  @Field(() => Int) rows!: number;
}

@ObjectType('DbSizeInfo')
export class DbSizeInfoModel {
  @Field(() => Float) totalBytes!: number;
  @Field(() => [DbSizeRowModel]) rows!: DbSizeRowModel[];
  @Field(() => Float) otherBytes!: number;
  @Field() file!: string;
}

@ObjectType('StatsBucket')
export class StatsBucketModel {
  @Field(() => Date) hour!: Date;
  @Field(() => Int) total!: number;
  @Field(() => Int) matched!: number;
}

@ObjectType('PathCount')
export class PathCountModel {
  /** 裸路径（流量页筛选仍按 path 列做 contains） */
  @Field() path!: string;
  /** 统一路由表示 http(s)://host[:port]/path（统计页展示这一列） */
  @Field() route!: string;
  @Field(() => Int) count!: number;
}

/** 请求方法分布（概览「统计」子页） */
@ObjectType('MethodCount')
export class MethodCountModel {
  @Field() method!: string;
  @Field(() => Int) count!: number;
}

/** 状态码精确分布（概览「统计」子页） */
@ObjectType('StatusCount')
export class StatusCountModel {
  @Field(() => Int) status!: number;
  @Field(() => Int) count!: number;
}

/** 命中规则排行（name 为空 = 规则已被删除，仅剩 id） */
@ObjectType('RuleHitCount')
export class RuleHitCountModel {
  @Field() ruleId!: string;
  @Field() name!: string;
  @Field(() => Int) count!: number;
}

/** 状态码分布（2xx/3xx/4xx/5xx 计数；999=drop 封禁记录单列 blocked） */
@ObjectType('StatusBuckets')
export class StatusBucketsModel {
  @Field(() => Int) s2xx!: number;
  @Field(() => Int) s3xx!: number;
  @Field(() => Int) s4xx!: number;
  @Field(() => Int) s5xx!: number;
  /** status===999：IP 封禁 drop 记录，不计入 s5xx / 错误率 */
  @Field(() => Int) sBlocked!: number;
}

/** 按小时聚合：hour 为 ISO 字符串，前端本地化展示 */
@ObjectType('HourlyBucket')
export class HourlyBucketModel {
  @Field() hour!: string;
  @Field(() => Int) total!: number;
  @Field(() => Int) matched!: number;
  @Field(() => Float) p95!: number;
  /** 按小时流量消耗（字节）：请求体 / 响应体 */
  @Field(() => Float) bytesIn!: number;
  @Field(() => Float) bytesOut!: number;
}

@ObjectType('Stats')
export class StatsModel {
  @Field(() => Int) rangeHours!: number;
  @Field(() => Int) total!: number;
  @Field(() => Int) matched!: number;
  @Field(() => Float) avgDurationMs!: number;
  @Field(() => Float) errorRate!: number;
  /** 是否有足够样本让错误率可信；前端据此显示「样本不足」 */
  @Field() errorRateReady!: boolean;
  /** 延迟分位（ms）；无样本时为 0 */
  @Field(() => Float) p50!: number;
  @Field(() => Float) p95!: number;
  @Field(() => Float) p99!: number;
  /** 窗口内平均吞吐（请求数 / 秒） */
  @Field(() => Float) reqPerSec!: number;
  /** v0.11.4 流量消耗（字节）：请求体 / 响应体 / 合计 */
  @Field(() => Float) bytesIn!: number;
  @Field(() => Float) bytesOut!: number;
  @Field(() => Float) bytesTotal!: number;
  @Field(() => StatusBucketsModel) statusBuckets!: StatusBucketsModel;
  @Field(() => [StatsBucketModel]) series!: StatsBucketModel[];
  /** 按小时明细，最多 24 桶 */
  @Field(() => [HourlyBucketModel]) hourly!: HourlyBucketModel[];
  @Field(() => [PathCountModel]) topPaths!: PathCountModel[];
  /** 请求方法分布（最多 8 项） */
  @Field(() => [MethodCountModel]) byMethod!: MethodCountModel[];
  /** 状态码精确分布（最多 10 项） */
  @Field(() => [StatusCountModel]) byStatus!: StatusCountModel[];
  /** 命中规则排行（最多 10 项） */
  @Field(() => [RuleHitCountModel]) topRules!: RuleHitCountModel[];
}

@ObjectType('RulePage')
export class RulePageModel {
  @Field(() => [RuleModel]) items!: RuleModel[];
  @Field(() => Int) total!: number;
  @Field() hasMore!: boolean;
}

@ObjectType('TrafficPage')
export class TrafficPageModel {
  @Field(() => [TrafficLogModel]) items!: TrafficLogModel[];
  @Field(() => Int) total!: number;
  @Field() hasMore!: boolean;
  /** trafficNear 返回：锚点（当前这条）在 items 中的下标 */
  @Field(() => Int, { nullable: true }) anchorIndex?: number | null;
  /** 用户/设备身份匹配口径（F10.9）：deviceId | deviceId+ip | userName | none */
  @Field(() => String, { nullable: true }) matchMode?: string | null;
}

@ObjectType('SessionPage')
export class SessionPageModel {
  @Field(() => [SessionModel]) items!: SessionModel[];
  @Field(() => Int) total!: number;
  @Field() hasMore!: boolean;
}

@ObjectType('BatchResult')
export class BatchResultModel {
  @Field(() => Int) count!: number;
}

@ObjectType('ExportResult')
export class ExportResultModel {
  @Field() json!: string;
}

/* ------------------------------ v1 增量类型 ------------------------------ */

/** 爬虫特征度：不落库，查询时由 CrawlerService 实时计算 */
@ObjectType('CrawlerScore')
export class CrawlerScoreModel {
  @Field(() => Int) score!: number;
  /** high | medium | low（GraphQL 对外是 String） */
  @Field() label!: string;
  /** JSON 文本：{path:{hit,evidence},header:{...},cors:{...}} */
  @Field() hits!: string;
}

/** 手动标记的爬虫路径 */
@ObjectType('CrawlerPathMark')
export class CrawlerPathMarkModel {
  @Field(() => ID) id!: string;
  @Field() path!: string;
  /** exact | prefix（本期禁止 regex） */
  @Field() matchType!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => Date) createdAt!: Date;
}

/** 文件管理视图：元数据 + 引用它的规则名 */
@ObjectType('ManagedFile')
export class ManagedFileModel {
  @Field(() => ID) id!: string;
  @Field() assetName!: string;
  @Field() originalName!: string;
  @Field() contentType!: string;
  @Field(() => Int) size!: number;
  @Field(() => Date) uploadedAt!: Date;
  @Field(() => [String]) referencedBy!: string[];
}

/** 恢复配置前的差异预览（敏感值类别化，不含明文） */
@ObjectType('ConfigDiff')
export class ConfigDiffModel {
  @Field() version!: string;
  @Field() exportedAt!: string;
  @Field(() => [ConfigDiffFieldModel]) changes!: ConfigDiffFieldModel[];
}

@ObjectType('ConfigDiffField')
export class ConfigDiffFieldModel {
  @Field() field!: string;
  @Field() current!: string;
  @Field() incoming!: string;
  @Field() changed!: boolean;
}

/** 清空历史响应结果 */
@ObjectType('ClearResult')
export class ClearResultModel {
  @Field(() => Int) count!: number;
  /** delete（物理删除）| clear_body（仅清响应体） */
  @Field() mode!: string;
}

/** 清空全部统计入参（quickfix）：默认只清运行时/统计数据，可选项默认 false */
@InputType('ClearAllStatsInput')
export class ClearAllStatsInput {
  @Field(() => Boolean, { nullable: true }) bannedIps?: boolean;
  @Field(() => Boolean, { nullable: true }) bannedDevices?: boolean;
  @Field(() => Boolean, { nullable: true }) auditLogs?: boolean;
  @Field(() => Boolean, { nullable: true }) crawlerMarks?: boolean;
}

/** 清空全部统计结果：各表删除行数明细（key=表语义名） */
@ObjectType('ClearAllStatsResult')
export class ClearAllStatsResultModel {
  @Field() detail!: string;
}

@ObjectType('KickResult')
export class KickResultModel {
  @Field(() => ID) id!: string;
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) reason?: string | null;
}

@ObjectType('AuditLogPage')
export class AuditLogPageModel {
  @Field(() => [AuditLogModel]) items!: AuditLogModel[];
  @Field(() => Int) total!: number;
}

@ObjectType('VersionInfo')
export class VersionInfoModel {
  @Field() current!: string;
  @Field(() => String, { nullable: true }) latest?: string | null;
  @Field() updateAvailable!: boolean;
  @Field() changelog!: string;
  @Field(() => Date, { nullable: true }) checkedAt?: Date | null;
  /** 本次检查用的更新源；null = 未配置（前端提示去设置页填写） */
  @Field(() => String, { nullable: true }) source?: string | null;
  /** 第2条：整型版本号，OTA 判据 */
  @Field(() => Int) currentCode!: number;
  @Field(() => Int, { nullable: true }) latestCode?: number | null;
}

@ObjectType('LicenseInfo')
export class LicenseInfoModel {
  /** SPDX 标识，如 GPL-3.0-or-later */
  @Field() spdx!: string;
  /** 人类可读名称 */
  @Field() name!: string;
  /** 版权声明行 */
  @Field() copyright!: string;
  /** 许可证官方地址 */
  @Field() url!: string;
  /** LICENSE 全文；读不到时为 null，前端降级只显示元信息 */
  @Field(() => String, { nullable: true }) text?: string | null;
}

/* ------------------------------ 输入类型 ------------------------------ */

@InputType()
export class TrafficFilterInput {
  /** v0.11.7：按流量 ID 精确筛选 */
  @Field(() => ID, { nullable: true }) id?: string;
  @Field(() => String, { nullable: true }) path?: string;
  @Field(() => String, { nullable: true }) method?: string;
  @Field(() => Int, { nullable: true }) status?: number;
  @Field(() => String, { nullable: true }) userName?: string;
  @Field(() => [String], { nullable: true }) userNames?: string[];
  @Field(() => String, { nullable: true }) deviceKey?: string;
  /** 多设备过滤（会话页批量查看流量跳转发来），后端 buildTrafficWhere 已支持 */
  @Field(() => [String], { nullable: true }) deviceKeys?: string[];
  @Field(() => String, { nullable: true }) kind?: string;
  /** v0.11.7：来源 IP（contains） */
  @Field(() => String, { nullable: true }) clientIp?: string;
  /** v0.11.7：站点名（contains） */
  @Field(() => String, { nullable: true }) siteName?: string;
  /** 业务设备号（deviceId）筛选：同时匹配 deviceIds 数组与旧 deviceKey 轴（F10.9） */
  @Field(() => String, { nullable: true }) deviceId?: string;
  /** 用户（accountKey）筛选：ID 匹配优先 + IP 推测，失败回退 userName（F10.9） */
  @Field(() => String, { nullable: true }) userId?: string;
  /** 命中规则筛选：只显示命中该规则的请求（带引号 contains，F10.19） */
  @Field(() => ID, { nullable: true }) hitRuleId?: string;
  /** 封禁访问：only=只看 / all=全部 / hide=隐藏（默认） */
  @Field(() => String, { nullable: true }) banned?: string;
  /**
   * 状态码范围语法：5xx / 2xx / 500-599。
   * 非法格式一律忽略（不打断流量页查询），解析规则见 traffic.service.ts。
   */
  @Field(() => String, { nullable: true }) statusPattern?: string;
  /** 模糊搜索字段白名单：path/userName/deviceKey/reqBody/respBody/sourceIp/ipLocation */
  @Field(() => [String], { nullable: true }) fuzzyFields?: string[];
  /** 模糊文本：仅当 fuzzyFields 非空时生效 */
  @Field(() => String, { nullable: true }) fuzzyText?: string;
  @Field(() => Date, { nullable: true }) from?: Date;
  @Field(() => Date, { nullable: true }) to?: Date;
  @Field(() => Int, { nullable: true }) limit?: number;
  @Field(() => Int, { nullable: true }) offset?: number;
}

/** 规则组新建/编辑入参（defaultParams 为 JSON 文本） */
@InputType()
export class RuleGroupInput {
  @Field() name!: string;
  @Field(() => String, { nullable: true }) description?: string;
  @Field(() => String, { nullable: true }) color?: string;
  @Field(() => String, { nullable: true }) defaultParams?: string;
}

/** 清空历史响应入参：mode=delete|clear_body，范围 before 或 all（二选一） */
@InputType()
export class ClearTrafficInput {
  @Field() mode!: string;
  @Field(() => Date, { nullable: true }) before?: Date;
  @Field(() => Boolean, { nullable: true }) all?: boolean;
}

/** 一键托管 HTML 入参 */
@InputType()
export class HostHtmlInput {
  @Field() filename!: string;
  @Field() base64!: string;
  /** 目标路径（不带前导 /） */
  @Field() path!: string;
  @Field(() => Int, { nullable: true }) status?: number;
  @Field(() => Boolean, { nullable: true }) overwrite?: boolean;
}

@InputType()
export class CreateRuleInput {
  @Field() name!: string;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
  @Field(() => Int, { nullable: true }) priority?: number;
  @Field(() => String, { nullable: true }) matchMethod?: string;
  @Field() matchPath!: string;
  @Field() action!: string;
  @Field(() => Int, { nullable: true }) mockStatus?: number;
  @Field(() => String, { nullable: true }) mockBody?: string;
  @Field(() => String, { nullable: true }) rewritePatch?: string;
  @Field(() => String, { nullable: true }) rewriteJsonPatch?: string;
  @Field(() => String, { nullable: true }) rewriteReqBody?: string;
  @Field(() => Int, { nullable: true }) delayMs?: number;
  @Field(() => String, { nullable: true }) note?: string;
  @Field(() => String, { nullable: true }) scopeSiteIds?: string;
  @Field(() => String, { nullable: true }) rewriteMode?: string;
  @Field(() => String, { nullable: true }) rewriteResHeaders?: string;
  @Field(() => String, { nullable: true }) rewriteReqHeaders?: string;
  @Field(() => String, { nullable: true }) rewriteSteps?: string;
  @Field(() => String, { nullable: true }) rewriteVariables?: string;
  @Field(() => String, { nullable: true }) ruleGroupId?: string;
  @Field(() => String, { nullable: true }) userGroupScope?: string;
  @Field(() => String, { nullable: true }) dropMode?: string;
  @Field(() => String, { nullable: true }) redirectTo?: string;
  @Field(() => Int, { nullable: true }) redirectStatus?: number;
  @Field(() => Int, { nullable: true }) overrideStatus?: number;
  @Field(() => String, { nullable: true }) condition?: string;
  @Field(() => String, { nullable: true }) responseFile?: string;
  @Field(() => String, { nullable: true }) responseFileType?: string;
  @Field(() => Boolean, { nullable: true }) smartContentType?: boolean;
  /** 透传模式：inherit | url（F10.17） */
  @Field(() => String, { nullable: true }) passthroughMode?: string;
  @Field(() => String, { nullable: true }) passthroughUrl?: string;
  @Field(() => String, { nullable: true }) passthroughPathMode?: string;
  @Field(() => String, { nullable: true }) passthroughPathPrefix?: string;
}

@InputType()
export class UpdateRuleInput {
  @Field(() => ID) id!: string;
  @Field(() => String, { nullable: true }) name?: string;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
  @Field(() => Int, { nullable: true }) priority?: number;
  @Field(() => String, { nullable: true }) matchMethod?: string;
  @Field(() => String, { nullable: true }) matchPath?: string;
  @Field(() => String, { nullable: true }) action?: string;
  @Field(() => Int, { nullable: true }) mockStatus?: number;
  @Field(() => String, { nullable: true }) mockBody?: string;
  @Field(() => String, { nullable: true }) rewritePatch?: string;
  @Field(() => String, { nullable: true }) rewriteJsonPatch?: string;
  @Field(() => String, { nullable: true }) rewriteReqBody?: string;
  @Field(() => Int, { nullable: true }) delayMs?: number;
  @Field(() => String, { nullable: true }) note?: string;
  @Field(() => String, { nullable: true }) scopeSiteIds?: string;
  @Field(() => String, { nullable: true }) rewriteMode?: string;
  @Field(() => String, { nullable: true }) rewriteResHeaders?: string;
  @Field(() => String, { nullable: true }) rewriteReqHeaders?: string;
  @Field(() => String, { nullable: true }) rewriteSteps?: string;
  @Field(() => String, { nullable: true }) rewriteVariables?: string;
  @Field(() => String, { nullable: true }) ruleGroupId?: string;
  @Field(() => String, { nullable: true }) userGroupScope?: string;
  @Field(() => String, { nullable: true }) dropMode?: string;
  @Field(() => String, { nullable: true }) redirectTo?: string;
  @Field(() => Int, { nullable: true }) redirectStatus?: number;
  @Field(() => Int, { nullable: true }) overrideStatus?: number;
  @Field(() => String, { nullable: true }) condition?: string;
  @Field(() => String, { nullable: true }) responseFile?: string;
  @Field(() => String, { nullable: true }) responseFileType?: string;
  @Field(() => Boolean, { nullable: true }) smartContentType?: boolean;
  @Field(() => String, { nullable: true }) passthroughMode?: string;
  @Field(() => String, { nullable: true }) passthroughUrl?: string;
  @Field(() => String, { nullable: true }) passthroughPathMode?: string;
  @Field(() => String, { nullable: true }) passthroughPathPrefix?: string;
}

@InputType()
export class UpdateConfigInput {
  @Field(() => String, { nullable: true }) upstreamBase?: string;
  @Field(() => Int, { nullable: true }) loginExpiredStatus?: number;
  @Field(() => String, { nullable: true }) loginExpiredMessage?: string;
  /** 错误率样本阈值（1..100000） */
  @Field(() => Int, { nullable: true }) minErrorSamples?: number;
  /** IP 封禁默认方式：drop / status403 */
  @Field(() => String, { nullable: true }) bannedDefaultMethod?: string;
  /** 封禁范围：user=只封用户/设备（默认）/ userAndIp=连带封禁关联 IP */
  @Field(() => String, { nullable: true }) banScope?: string;
  /** OTA 更新源地址；传空串表示关闭在线更新 */
  @Field(() => String, { nullable: true }) otaBaseUrl?: string;
  /** OTA 更新源分享码；传空串表示不带该参数 */
  @Field(() => String, { nullable: true }) otaShareCode?: string;
  /** 管理 cookie 仅经 HTTPS 传输（需在 TLS 之后部署） */
  @Field(() => Boolean, { nullable: true }) cookieSecure?: boolean;
  /** CORS 来源白名单：逗号分隔的 http(s)://host，传空串=反射任意 Origin */
  @Field(() => String, { nullable: true }) corsOrigins?: string;
  /** 可信代理白名单：逗号分隔 IP/CIDR，传空串=信任本机与私网 */
  @Field(() => String, { nullable: true }) trustedProxies?: string;
  /** 请求/响应体隐私打码开关（G10 可选开关）：开=落库前打码；关=体明文落库（默认） */
  @Field(() => Boolean, { nullable: true }) maskSensitiveBody?: boolean;

  @Field(() => Boolean, { nullable: true }) maskSensitiveHeaders?: boolean;
  /** WAF 持久受信管理 IP 列表（F10.22）：逗号分隔 IP/CIDR，空串=无 */
  @Field(() => String, { nullable: true }) wafTrustedIps?: string;
  /** v0.11.4 白名单语义：only | exempt；非法值回退 only */
  @Field(() => String, { nullable: true }) wafWhitelistMode?: string;
  /** v0.11.4 智能反爬参数（JSON 文本） */
  @Field(() => String, { nullable: true }) crawlerConfig?: string;
  /** deviceId 反查总开关（F10.27）：false=前端入口置灰 */
  @Field(() => Boolean, { nullable: true }) deviceLookupEnabled?: boolean;
  /** 反查查询端点（http/https 绝对地址）；空串=未配置 */
  @Field(() => String, { nullable: true }) deviceLookupUrl?: string;
  /** 参数模板：{deviceId} 占位符替换 */
  @Field(() => String, { nullable: true }) deviceLookupParamTemplate?: string;
  /** 反查协议（F12.3）：'ygk' | 'generic'；其余值回退 'ygk' */
  @Field(() => String, { nullable: true }) deviceLookupProtocol?: string;
  /** 响应字段映射 JSON 文本；空串=约定默认路径 */
  @Field(() => String, { nullable: true }) deviceLookupUserFields?: string;
  /** 文件管理上传单文件上限（F11.3，字节；1MB–80MB） */
  @Field(() => Int, { nullable: true }) maxUploadBytes?: number;
  /** 移动端长按拖拽门限（v0.10.4，毫秒；40–600，越界自动夹紧） */
  @Field(() => Int, { nullable: true }) dragPressMs?: number;
  /** RP++ 默认上游文件夹 */
  @Field(() => String, { nullable: true }) defaultUpstreamFolder?: string;
  /** RP++ 未匹配站点规则（JSON 文本） */
  @Field(() => String, { nullable: true }) unmatchedSiteRule?: string;
  /** 控件尺寸档位（v1.0.1）：compact / cozy / large；非法值回退 cozy */
  @Field(() => String, { nullable: true }) uiDensity?: string;
  /** v2.0.0：是否使用预览版 Rust engine 数据面 */
  @Field(() => Boolean, { nullable: true }) usePreviewEngine?: boolean;
  /** v2.0.0-a3：数据面引擎档位 */
  @Field(() => String, { nullable: true }) engineTier?: string;
}

/* ------------------------------ v0.9.0 增量类型 ------------------------------ */

/** 业务设备身份（F10.5/F10.9） */
@ObjectType('DeviceIdentity')
export class DeviceIdentityModel {
  @Field(() => ID) id!: string;
  @Field() deviceId!: string;
  @Field(() => Date) firstSeenAt!: Date;
  @Field(() => Date) lastSeenAt!: Date;
  @Field(() => Int) hitCount!: number;
  /** JSON 文本数组：出现过的 clientIp（≤50） */
  @Field() ips!: string;
  /** JSON 文本数组：绑定用户 [{accountKey,userName,deviceKey,firstAt,lastAt}]（≤20） */
  @Field() users!: string;
  /** 最近一次出现的位置归属 */
  @Field() lastGeo!: string;
}

/** 规则过滤前置 dry-run 入参（F10.6；Q7 拍板：默认最近 24h） */
@InputType()
export class RuleDryRunInput {
  @Field(() => String, { nullable: true }) path?: string;
  @Field(() => String, { nullable: true }) clientIp?: string;
  @Field(() => String, { nullable: true }) userName?: string;
  @Field(() => String, { nullable: true }) deviceId?: string;
  /** 样本窗口（小时），默认 24 */
  @Field(() => Int, { nullable: true }) windowHours?: number;
  /** 样本上限，默认 200 */
  @Field(() => Int, { nullable: true }) limit?: number;
}

/** 规则 dry-run 结果：命中数 + 命中规则 id + 样本列表 */
@ObjectType('RuleDryRunResult')
export class RuleDryRunResultModel {
  /** 样本窗口内的请求总数 */
  @Field(() => Int) total!: number;
  /** 命中任意规则的样本数 */
  @Field(() => Int) matchedCount!: number;
  /** 样本命中的规则 id 去重集合 */
  @Field(() => [ID]) matchedIds!: string[];
  /** 样本列表（TrafficLog 投影） */
  @Field(() => [TrafficLogModel]) samples!: TrafficLogModel[];
}

/** 规则最近一次 JSON 响应样例（改写工具入参来源） */
@ObjectType('JsonSample')
export class JsonSampleModel {
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) body?: string | null;
  @Field(() => String, { nullable: true }) contentType?: string | null;
  @Field(() => Date, { nullable: true }) capturedAt?: Date | null;
  @Field(() => ID, { nullable: true }) trafficId?: string | null;
}

/** 单步改写预览：step 是可粘贴进 rewriteSteps 的 JSON 文本 */
@ObjectType('StepPreview')
export class StepPreviewModel {
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) step?: string | null;
  @Field(() => String, { nullable: true }) patched?: string | null;
  @Field(() => String, { nullable: true }) error?: string | null;
}

/** 整组改写预览：before/after 为 JSON 文本 */
@ObjectType('RewritePreview')
export class RewritePreviewModel {
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) before?: string | null;
  @Field(() => String, { nullable: true }) after?: string | null;
  @Field(() => Int, { nullable: true }) stepsApplied?: number | null;
  @Field(() => String, { nullable: true }) error?: string | null;
}

@InputType()
export class JsonStepInput {
  /** 响应样例 JSON 文本 */
  @Field() jsonSample!: string;
  /** 点路径，如 data.status */
  @Field() path!: string;
  /** literal=按字面量字符串写入｜type-preserve=按样例原类型转换 */
  @Field(() => String, { nullable: true, defaultValue: 'literal' }) valueMode?: string;
  @Field(() => String, { nullable: true }) value?: string;
}

/* ------------------------------ 控制台日志 ------------------------------ */

@ObjectType('ConsoleLog')
export class ConsoleLogModel {
  @Field(() => Int) seq!: number;
  @Field(() => Date) ts!: Date;
  /** debug | log | info | warn | error */
  @Field() level!: string;
  @Field() text!: string;
}

@ObjectType('ConsoleLogPage')
export class ConsoleLogPageModel {
  @Field(() => [ConsoleLogModel]) items!: ConsoleLogModel[];
  @Field(() => Int) total!: number;
  /** 当前缓冲里最大的序号，前端可据此增量拉取 */
  @Field(() => Int) lastSeq!: number;
}

/* ------------------------------ v0.9.0 T07 增量类型 ------------------------------ */

/** WAF 访问控制黑白名单规则（F10.22） */
@ObjectType('WafAccessRule')
export class WafAccessRuleModel {
  @Field(() => ID) id!: string;
  /** whitelist | blacklist（白名单优先于黑名单） */
  @Field() list!: string;
  /** cidr | geo */
  @Field() kind!: string;
  /** kind=cidr：CIDR 文本（host 位归一后存储） */
  @Field() pattern!: string;
  /** kind=geo：国家名（与 IpGeo.country 等值匹配） */
  @Field() country!: string;
  /** kind=geo：省/州级行政区；空串=仅国家级匹配 */
  @Field() region!: string;
  /** drop（落库 999）| status403 */
  @Field() method!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field() enabled!: boolean;
  @Field(() => Date) createdAt!: Date;
  @Field(() => Date) updatedAt!: Date;
}

/** WAF 访问控制规则新建/编辑入参（CIDR/地域格式非法时 400） */
@InputType('WafAccessRuleInput')
export class WafAccessRuleInput {
  @Field(() => String, { nullable: true }) list?: string;
  @Field(() => String, { nullable: true }) kind?: string;
  @Field(() => String, { nullable: true }) pattern?: string;
  @Field(() => String, { nullable: true }) country?: string;
  @Field(() => String, { nullable: true }) region?: string;
  @Field(() => String, { nullable: true }) method?: string;
  @Field(() => String, { nullable: true }) note?: string;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
}

/** 批量导入结果：非法行跳过不中断（F10.22） */
@ObjectType('WafImportResult')
export class WafImportResultModel {
  @Field(() => Int) imported!: number;
  @Field(() => [String]) skipped!: string[];
}

/** 反查绑定用户单项（预览 / 写入共用） */
@ObjectType('DeviceUser')
export class DeviceUserModel {
  @Field(() => String, { nullable: true }) userName?: string | null;
  /** 用户唯一 ID（ygk 协议 = data.uid，uid 为主键） */
  @Field(() => String, { nullable: true }) accountKey?: string | null;
  /** 真实姓名（ygk data.name，展示字段） */
  @Field(() => String, { nullable: true }) name?: string | null;
  /** 组织/班级名（ygk data.organName，展示字段） */
  @Field(() => String, { nullable: true }) organName?: string | null;
}

@InputType('DeviceUserInput')
export class DeviceUserInput {
  @Field(() => String, { nullable: true }) userName?: string;
  @Field(() => String, { nullable: true }) accountKey?: string;
  @Field(() => String, { nullable: true }) name?: string;
  @Field(() => String, { nullable: true }) organName?: string;
}

/** deviceId 反查结果（失败 ok=false 不 throw；仅 query 类请求，严禁登录，F10.27） */
@ObjectType('DeviceLookupResult')
export class DeviceLookupResultModel {
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) message?: string | null;
  @Field(() => [DeviceUserModel]) users!: DeviceUserModel[];
}

/** v0.9.6：deviceId 反查真人 + 历史批量归集结果 */
@ObjectType('IdentityMergeResult')
export class IdentityMergeResultModel {
  @Field() ok!: boolean;
  @Field(() => String, { nullable: true }) message?: string | null;
  @Field() deviceId!: string;
  @Field(() => String, { nullable: true }) accountKey?: string | null;
  @Field(() => String, { nullable: true }) userName?: string | null;
  @Field(() => String, { nullable: true }) encryptedToken?: string | null;
  @Field(() => Number) matched!: number;
}

/** v0.10.3 备份：单表行数 */
@ObjectType('BackupTableCount')
export class BackupTableCountModel {
  @Field() table!: string;
  @Field(() => Int) rows!: number;
}

/** v0.10.3 备份：预览结果（恢复前展示「将写入 N 条」） */
@ObjectType('BackupPreview')
export class BackupPreviewModel {
  @Field(() => Int) version!: number;
  @Field() exportedAt!: string;
  @Field(() => [BackupTableCountModel]) counts!: BackupTableCountModel[];
}

/** v0.10.3 备份：恢复结果 */
@ObjectType('BackupRestoreResult')
export class BackupRestoreResultModel {
  @Field(() => [BackupTableCountModel]) tables!: BackupTableCountModel[];
  @Field(() => Int) totalWritten!: number;
}

// ---------------------------------------------------------------- v0.11.1 API 密钥 / 用户策略

@ObjectType('ApiKey')
export class ApiKeyModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  /** 展示前缀（npk_ + 8 位）；明文只在创建时返回一次 */
  @Field() prefix!: string;
  @Field(() => [String]) scopes!: string[];
  @Field() enabled!: boolean;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => Date, { nullable: true }) lastUsedAt?: Date | null;
  @Field(() => Date, { nullable: true }) expiresAt?: Date | null;
  @Field() createdAt!: Date;
  @Field() expired!: boolean;
}

@ObjectType('ApiScopeInfo')
export class ApiScopeInfoModel {
  @Field() id!: string;
  @Field() label!: string;
  @Field() hint!: string;
  /** v0.11.6 分组：前端按组渲染权限矩阵 */
  @Field() group!: string;
}

@ObjectType('CreatedApiKey')
export class CreatedApiKeyModel {
  /** 完整密钥，只出现这一次 */
  @Field() key!: string;
  @Field(() => ApiKeyModel) view!: ApiKeyModel;
}

@InputType('CreateApiKeyInput')
export class CreateApiKeyInput {
  @Field() name!: string;
  @Field(() => [String]) scopes!: string[];
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 有效期天数；空 = 永久 */
  @Field(() => Int, { nullable: true }) expiresInDays?: number | null;
}

@ObjectType('UserPolicy')
export class UserPolicyModel {
  @Field(() => ID) id!: string;
  @Field() userName!: string;
  /** 策略 JSON 文本（前端用编辑器展示，避免自定义 scalar） */
  @Field() policyJson!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field() updatedBy!: string;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
}

@ObjectType('UserPolicyPage')
export class UserPolicyPageModel {
  @Field(() => [UserPolicyModel]) items!: UserPolicyModel[];
  @Field(() => Int) total!: number;
}

@InputType('SaveUserPolicyInput')
export class SaveUserPolicyInput {
  @Field() userName!: string;
  @Field() policyJson!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
}

/* ==================== RP++ Pages / Workers ==================== */

@ObjectType('Page')
export class PageModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() folderName!: string;
  @Field() routePrefix!: string;
  /** 绑定的主机名（逗号分隔，支持 *.example.com）；空=不限主机（v2.0.0-a2） */
  @Field() hosts!: string;
  @Field() indexFile!: string;
  @Field() enabled!: boolean;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
}

@InputType('PageInput')
export class PageInput {
  @Field(() => ID, { nullable: true }) id?: string;
  @Field() name!: string;
  @Field() folderName!: string;
  @Field(() => String, { nullable: true }) routePrefix?: string;
  @Field(() => String, { nullable: true }) hosts?: string;
  @Field(() => String, { nullable: true }) indexFile?: string;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
  @Field(() => String, { nullable: true }) note?: string;
}

/** 插件搜索命中（v1.0.1）：由插件的 searchProvider 产出，前端直接渲染并跳转 */
@ObjectType('PluginSearchHit')
export class PluginSearchHitModel {
  @Field() id!: string;
  @Field() title!: string;
  @Field(() => String, { nullable: true }) subtitle?: string | null;
  /** 控制台内跳转路径（含 query） */
  @Field() to!: string;
  /** 额外的可匹配文本（不展示） */
  @Field(() => String, { nullable: true }) extra?: string | null;
}

/** 插件搜索结果分组（一个插件可提供多个分组） */
@ObjectType('PluginSearchGroup')
export class PluginSearchGroupModel {
  @Field() group!: string;
  @Field() label!: string;
  @Field(() => Int) weight!: number;
  /** 提供该分组的插件 id */
  @Field() pluginId!: string;
  @Field(() => [PluginSearchHitModel]) hits!: PluginSearchHitModel[];
}

@ObjectType('Worker')
export class WorkerModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() script!: string;
  @Field() route!: string;
  /** 绑定的主机名（逗号分隔，支持 *.example.com）；空=不限主机（v2.0.0-a2） */
  @Field() hosts!: string;
  @Field() enabled!: boolean;
  @Field(() => Int) execCount!: number;
  @Field(() => Date, { nullable: true }) lastRunAt?: Date | null;
  /** 脚本超时（毫秒）；0=用全局默认 */
  @Field(() => Int) timeoutMs!: number;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
}

@InputType('WorkerInput')
export class WorkerInput {
  @Field(() => ID, { nullable: true }) id?: string;
  @Field() name!: string;
  @Field() script!: string;
  @Field(() => String, { nullable: true }) route?: string;
  @Field(() => String, { nullable: true }) hosts?: string;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
  @Field(() => Int, { nullable: true }) timeoutMs?: number;
  @Field(() => String, { nullable: true }) note?: string;
}

@ObjectType('WorkerRunResult')
export class WorkerRunResultModel {
  @Field() ok!: boolean;
  /** 返回值文本（JSON.stringify 后的可读形式） */
  @Field() result!: string;
  /** 运行日志（console.log 收集） */
  @Field(() => [String]) logs!: string[];
  /** 错误文本（失败时） */
  @Field(() => String, { nullable: true }) error?: string;
  /** 执行耗时（毫秒） */
  @Field(() => Int) durationMs!: number;
  /** mitmproxy 风格 flow 快照（JSON 字符串：request/response/killed），供试运行查看改写结果 */
  @Field(() => String, { nullable: true }) flowJson?: string;
}

@ObjectType('ResourceUsage')
export class ResourceUsageModel {
  @Field(() => Number) cpuPercent!: number;
  @Field() memUsedMb!: number;
  @Field() memTotalMb!: number;
  @Field(() => Number) memPercent!: number;
  @Field(() => [Number]) loadAvg!: number[];
  @Field() uptimeSeconds!: number;
  @Field() platform!: string;
  @Field() nodeVersion!: string;
}

/** v2.0.0-a5：OTA 更新源预设 + 实时延迟 */
@ObjectType('OtaSource')
export class OtaSourceModel {
  @Field() id!: string;
  @Field() label!: string;
  @Field() baseUrl!: string;
  @Field() accelerated!: boolean;
  /** 探测延迟（ms）；-1 表示不可达 */
  @Field(() => Int) latencyMs!: number;
  @Field() reachable!: boolean;
}
