import { UseGuards } from '@nestjs/common';
import { Args, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ClusterService } from './cluster.service';
import { ClusterAddNodeResultModel, ClusterNodeModel, ClusterSummaryModel } from './cluster.types';

/**
 * 集群管理（控制台侧，需登录）。
 * 节点只能通过这里添加——明文 token 只在 addNode 时返回一次。
 * 配置变更后需手动 bumpConfigVersion，slave 才会拉取新快照。
 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class ClusterResolver {
  constructor(private readonly cluster: ClusterService) {}

  @Query(() => [ClusterNodeModel])
  clusterNodes() {
    return this.cluster.listNodes();
  }

  @Query(() => ClusterSummaryModel)
  clusterSummary() {
    return this.cluster.summary();
  }

  @Mutation(() => ClusterAddNodeResultModel)
  addClusterNode(@Args('name') name: string) {
    return this.cluster.addNode(name, 'slave');
  }

  @Mutation(() => Boolean)
  async removeClusterNode(@Args('nodeId', { type: () => ID }) nodeId: string) {
    await this.cluster.removeNode(nodeId);
    return true;
  }

  /** 配置变更后调用：自增版本号，下次心跳 slave 会拉新快照 */
  @Mutation(() => Int)
  bumpClusterConfigVersion() {
    return this.cluster.bumpConfigVersion();
  }
}
