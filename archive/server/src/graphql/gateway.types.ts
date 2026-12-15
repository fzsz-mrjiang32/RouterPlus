import { Field, ID, InputType, Int, ObjectType } from '@nestjs/graphql';

@ObjectType('Site')
export class SiteModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() enabled!: boolean;
  @Field(() => Int) listenPort!: number;
  @Field(() => Int) tlsPort!: number;
  /** both | http | https | legacy */
  @Field() protocols!: string;
  /** v0.10.0：多端口绑定 JSON 文本；空串=回退旧字段 */
  @Field(() => String, { nullable: true }) portBindings?: string | null;
  @Field() serverNames!: string;
  /** 入站路径前缀，如 /fzsz；空 = 该域名下所有路径 */
  @Field() sourcePath!: string;
  @Field() tls!: boolean;
  @Field(() => String, { nullable: true }) certificateId?: string | null;
  @Field() targetScheme!: string;
  @Field() targetHost!: string;
  @Field(() => Int) targetPort!: number;
  @Field() targetPath!: string;
  @Field() preserveHost!: boolean;
  @Field(() => String, { nullable: true }) identityModuleId?: string | null;
  @Field() extraHeaders!: string;
  @Field() isConsole!: boolean;
  /** 网络选项：拦截常见漏洞探测路径 */
  @Field() blockExploits!: boolean;
  /** 网络选项：拒绝 WebSocket 升级 */
  @Field() blockWebsocket!: boolean;
  /** 网络选项：HTTP/2（当前运行时未启用，仅存储） */
  @Field() http2!: boolean;
  /** 网络选项：响应缓存 */
  @Field() cacheEnabled!: boolean;
  /** 响应缓存 TTL（秒） */
  @Field(() => Int) cacheTtl!: number;
  @Field(() => Int) orderNo!: number;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 计算字段：对外可访问地址 */
  @Field(() => [String]) publicUrls!: string[];
  /** 计算字段：上游基地址 */
  @Field() upstream!: string;
  @Field(() => Date) createdAt!: Date;
  @Field(() => Date) updatedAt!: Date;
}

@ObjectType('Certificate')
export class CertificateModel {
  @Field(() => ID) id!: string;
  @Field() domain!: string;
  @Field() altNames!: string;
  @Field() provider!: string;
  @Field() challenge!: string;
  @Field() status!: string;
  @Field(() => Date, { nullable: true }) expiresAt?: Date | null;
  @Field(() => String, { nullable: true }) lastError?: string | null;
  @Field(() => String, { nullable: true }) dnsAccountId?: string | null;
  /** 私钥类型：ec-256 | ec-384 | rsa-2048 */
  @Field() keyType!: string;
  @Field() autoRenew!: boolean;
  @Field() hasKey!: boolean;
  @Field(() => Int, { nullable: true }) daysLeft?: number | null;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => Date) createdAt!: Date;
}

/** 证书详情（从 PEM 解析，解析失败时各字段为空串） */
@ObjectType('CertificateDetail')
export class CertificateDetailModel {
  @Field(() => ID) id!: string;
  @Field() domain!: string;
  @Field() altNames!: string;
  @Field() provider!: string;
  @Field() challenge!: string;
  @Field() status!: string;
  @Field() keyType!: string;
  @Field() autoRenew!: boolean;
  @Field() hasKey!: boolean;
  @Field(() => Date, { nullable: true }) expiresAt?: Date | null;
  @Field(() => Int, { nullable: true }) daysLeft?: number | null;
  @Field(() => String, { nullable: true }) lastError?: string | null;
  /** 证书主体 CN */
  @Field() subject!: string;
  /** 签发者（Let's Encrypt / 自签 / …） */
  @Field() issuer!: string;
  @Field() serialNumber!: string;
  @Field() signatureAlgorithm!: string;
  @Field() validFrom!: string;
  @Field() validTo!: string;
  /** SAN 完整列表 */
  @Field() subjectAltNames!: string;
  /** 公钥算法（EC / RSA）与位数 */
  @Field() publicKey!: string;
  /** PEM 中包含的证书链数量 */
  @Field(() => Int) chainCount!: number;
}

@ObjectType('DnsAccount')
export class DnsAccountModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() provider!: string;
  /** 只下发掩码，明文永不出网 */
  @Field() apiTokenMasked!: string;
  @Field() zoneId!: string;
  @Field() autoDns!: boolean;
  @Field() publicIp!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => Date) createdAt!: Date;
}

@ObjectType('IdentityModule')
export class IdentityModuleModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() kind!: string;
  @Field() config!: string;
  @Field() enabled!: boolean;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 作用域：引用该模块的站点 id */
  @Field(() => [String]) siteIds!: string[];
  @Field(() => Date) createdAt!: Date;
}

@ObjectType('Plugin')
export class PluginModel {
  @Field(() => ID) id!: string;
  @Field() name!: string;
  @Field() version!: string;
  @Field() enabled!: boolean;
  @Field() config!: string;
  /** 配置表单定义（JSON 数组），前端据此渲染 UI，不再让用户手写 JSON */
  @Field() configSchema!: string;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 插件声明的能力，前端据此决定展示哪个配置面板 */
  @Field(() => [String]) capabilities!: string[];
  @Field(() => String, { nullable: true }) description?: string | null;
  /** v0.11.6：true=内嵌实现随包分发；false=外部协议插件（当前仅 boeyu） */
  @Field() builtin!: boolean;
  /** v0.11.6：该插件注册的内核切点 */
  @Field(() => [String]) hooks!: string[];
  /** v0.11.6：该插件订阅的事件 */
  @Field(() => [String]) listens!: string[];
}

@ObjectType('GatewayPort')
export class GatewayPortModel {
  /** 手工端口为数据库 id；运行时端口为 runtime:<port>，不可编辑/删除 */
  @Field(() => ID) id!: string;
  @Field(() => Int) port!: number;
  @Field() tls!: boolean;
  @Field() enabled!: boolean;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field() listening!: boolean;
  @Field(() => Int) sites!: number;
  @Field() console!: boolean;
  @Field(() => String, { nullable: true }) error?: string | null;
  /** declared=端口管理声明｜site=站点占用｜console=控制台 */
  @Field() source!: string;
  /** 入站协议：http | socks5 | transparent（v2.0.0-a14） */
  @Field(() => String) protocol!: string;
}

@InputType()
export class GatewayPortInput {
  /** 有 id 为编辑，无 id 为新增 */
  @Field(() => ID, { nullable: true }) id?: string | null;
  @Field(() => Int) port!: number;
  @Field(() => Boolean, { nullable: true }) tls?: boolean;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 入站协议：http | socks5 | transparent（非法值回退 http） */
  @Field(() => String, { nullable: true }) protocol?: string;
}

@ObjectType('PortStatus')
export class PortStatusModel {
  @Field(() => Int) port!: number;
  @Field() tls!: boolean;
  @Field(() => Int) sites!: number;
  @Field() console!: boolean;
  @Field() listening!: boolean;
  @Field(() => String, { nullable: true }) error?: string | null;
  @Field(() => String, { nullable: true }) protocol?: string | null;
  @Field(() => String, { nullable: true }) note?: string | null;
  @Field(() => Boolean, { nullable: true }) declared?: boolean | null;
}

@InputType()
export class SiteInput {
  @Field() name!: string;
  @Field() enabled!: boolean;
  @Field(() => Int) listenPort!: number;
  @Field(() => Int) tlsPort!: number;
  /** both | http | https | legacy */
  @Field() protocols!: string;
  /** v0.10.0：多端口绑定 JSON 文本；空串=回退旧字段 */
  @Field(() => String, { nullable: true }) portBindings?: string | null;
  @Field() serverNames!: string;
  /** 入站路径前缀，如 /fzsz；空 = 该域名下所有路径 */
  @Field() sourcePath!: string;
  @Field() tls!: boolean;
  @Field(() => String, { nullable: true }) certificateId?: string | null;
  @Field() targetScheme!: string;
  @Field() targetHost!: string;
  @Field(() => Int) targetPort!: number;
  @Field() targetPath!: string;
  @Field() preserveHost!: boolean;
  @Field(() => String, { nullable: true }) identityModuleId?: string | null;
  @Field(() => String, { nullable: true }) extraHeaders?: string;
  /** 网络选项；不传表示沿用后端默认（false/false/true/false/60） */
  @Field(() => Boolean, { nullable: true }) blockExploits?: boolean;
  @Field(() => Boolean, { nullable: true }) blockWebsocket?: boolean;
  @Field(() => Boolean, { nullable: true }) http2?: boolean;
  @Field(() => Boolean, { nullable: true }) cacheEnabled?: boolean;
  @Field(() => Int, { nullable: true }) cacheTtl?: number;
  @Field(() => Int, { nullable: true }) orderNo?: number;
  @Field(() => String, { nullable: true }) note?: string | null;
  /** 保存后自动申请 Let's Encrypt 证书（仅当站点要求 HTTPS 且还没有证书） */
  @Field(() => Boolean, { nullable: true }) autoCert?: boolean;
}
