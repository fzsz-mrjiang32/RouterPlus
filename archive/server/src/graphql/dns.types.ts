import { Field, InputType, Int, ObjectType } from '@nestjs/graphql';

/** Cloudflare Zone（界面只用到 id / name / status） */
@ObjectType('DnsZone')
export class DnsZoneModel {
  @Field() id!: string;
  @Field() name!: string;
  /** active / pending / moved … */
  @Field() status!: string;
}

/** Cloudflare DNS 记录 */
@ObjectType('DnsRecord')
export class DnsRecordModel {
  @Field() id!: string;
  @Field() type!: string;
  @Field() name!: string;
  @Field() content!: string;
  /** 1 = Cloudflare 的 "Auto" */
  @Field(() => Int) ttl!: number;
  /** 橙色云开关（仅 A/AAAA/CNAME 有意义） */
  @Field() proxied!: boolean;
  @Field(() => String, { nullable: true }) modifiedOn?: string | null;
}

/** 新增 / 编辑 DNS 记录入参：带 id 表示改，不带表示建 */
@InputType()
export class DnsRecordInput {
  @Field() type!: string;
  @Field() name!: string;
  @Field() content!: string;
  @Field(() => Int, { nullable: true }) ttl?: number;
  @Field(() => Boolean, { nullable: true }) proxied?: boolean;
  @Field(() => String, { nullable: true }) id?: string | null;
}
