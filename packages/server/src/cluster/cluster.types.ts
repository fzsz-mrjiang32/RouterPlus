import { Field, Int, ObjectType } from '@nestjs/graphql';

@ObjectType('ClusterNode')
export class ClusterNodeModel {
  @Field() nodeId!: string;
  @Field() name!: string;
  @Field() role!: string;
  @Field() status!: string;
  @Field(() => Int) configVersion!: number;
  @Field(() => String, { nullable: true }) lastSeenAt?: string | null;
  @Field(() => String, { nullable: true }) lastError?: string | null;
  @Field(() => String, { nullable: true }) version?: string | null;
  @Field(() => Int, { nullable: true }) versionCode?: number | null;
  @Field(() => String, { nullable: true }) listenAddr?: string | null;
}

@ObjectType('ClusterAddNodeResult')
export class ClusterAddNodeResultModel {
  @Field(() => ClusterNodeModel) node!: ClusterNodeModel;
  /** 明文 token，仅此一次返回，稍后无法再取回 */
  @Field() token!: string;
}

@ObjectType('ClusterSummary')
export class ClusterSummaryModel {
  @Field(() => Int) total!: number;
  @Field(() => Int) online!: number;
  @Field(() => Int) offline!: number;
  @Field(() => Int) configVersion!: number;
}
