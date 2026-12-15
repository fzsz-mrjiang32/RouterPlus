import { Field, Float, Int, ObjectType } from '@nestjs/graphql';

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
  /** 二期：心跳上报的节点统计（JSON 文本，白名单数值键） */
  @Field(() => String, { nullable: true }) stats?: string | null;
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

/** 单节点统计（二期：跨节点聚合） */
@ObjectType('ClusterNodeTraffic')
export class ClusterNodeTrafficModel {
  @Field() nodeId!: string;
  @Field() name!: string;
  @Field() status!: string;
  /** 该节点最近一次心跳上报的统计 JSON（null = 从未上报） */
  @Field(() => String, { nullable: true }) stats?: string | null;
}

/** 集群级聚合统计 */
@ObjectType('ClusterTrafficTotals')
export class ClusterTrafficTotalsModel {
  @Field(() => Float) requests!: number;
  @Field(() => Float) bytesIn!: number;
  @Field(() => Float) bytesOut!: number;
  @Field(() => Int) online!: number;
  @Field(() => Int) total!: number;
}

@ObjectType('ClusterTraffic')
export class ClusterTrafficModel {
  @Field(() => [ClusterNodeTrafficModel]) nodes!: ClusterNodeTrafficModel[];
  @Field(() => ClusterTrafficTotalsModel) totals!: ClusterTrafficTotalsModel;
}
