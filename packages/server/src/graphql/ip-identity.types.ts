import { Field, InputType, Int, ObjectType } from '@nestjs/graphql';

/** IP 绑定的单个用户（F10.9 多用户绑定展示） */
@ObjectType('IpUserBinding')
export class IpUserBindingModel {
  @Field(() => String, { nullable: true }) userName?: string | null;
  @Field(() => String, { nullable: true }) accountKey?: string | null;
  /** 该 (ip, 用户) 组合最近一次出现时间 */
  @Field(() => Date) lastSeen!: Date;
}

/**
 * IP 身份视图的一行：同一 IP 的请求量、归属、绑定身份与封禁状态。
 * 字段全部由 IpIdentityService 在内存合并后给出，前端不再二次聚合。
 */
@ObjectType('IpIdentity')
export class IpIdentityModel {
  @Field() ip!: string;
  /** 时间窗口内的请求量 */
  @Field(() => Int) count!: number;
  /** 最近一次出现时间 */
  @Field(() => Date) lastSeen!: Date;
  /** 归属地文本，未知为空串 */
  @Field() geo!: string;
  /** 绑定到的用户名（身份模块解析出来的），未绑定为 null */
  @Field(() => String, { nullable: true }) userName?: string | null;
  /** 账号键（uid / accountKey），可单独存在 */
  @Field(() => String, { nullable: true }) accountKey?: string | null;
  @Field() banned!: boolean;
  @Field(() => Date, { nullable: true }) banExpiresAt?: Date | null;
  /** 批量标记/备注，未标记为 null */
  @Field(() => String, { nullable: true }) tag?: string | null;
  /** 是否可信白名单 IP（命中封禁也放行） */
  @Field() whitelisted!: boolean;
  /** 绑定用户全集（F10.9：一个 IP 可绑定多个用户，按 lastSeen 新→旧） */
  @Field(() => [IpUserBindingModel]) users!: IpUserBindingModel[];
}

/** IP 身份筛选入参（F10.3）：条件可叠加、可清空 */
@InputType('IpIdentityFilterInput')
export class IpIdentityFilterInput {
  /** IP 模糊匹配 */
  @Field(() => String, { nullable: true }) ip?: string;
  /** 标签模糊匹配 */
  @Field(() => String, { nullable: true }) tag?: string;
  /** true=只看已封禁；false=只看未封禁 */
  @Field(() => Boolean, { nullable: true }) banned?: boolean;
  /** true=只看白名单；false=只看非白名单 */
  @Field(() => Boolean, { nullable: true }) whitelisted?: boolean;
  /** 只看绑定了用户的 IP */
  @Field(() => Boolean, { nullable: true }) onlyBound?: boolean;
  /** 国家多选（F10.21）：geo 文本 startsWith（country 恒在首位）；geo='' 恒不匹配 */
  @Field(() => [String], { nullable: true }) countries?: string[];
  /** 省/州级单选（F10.21）：与 countries 叠加为 `国家 地区` 前缀 */
  @Field(() => String, { nullable: true }) region?: string;
}

/** IP 身份排序入参（F10.3） */
@InputType('IpIdentitySortInput')
export class IpIdentitySortInput {
  /** lastSeen | count | ip | tag */
  @Field() field!: string;
  /** asc | desc */
  @Field(() => String, { nullable: true, defaultValue: 'desc' }) order?: string;
}
