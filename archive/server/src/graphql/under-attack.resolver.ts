import { Args, Field, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UnderAttackService, type UnderAttackStatus } from '../traffic/under-attack.service';

@ObjectType()
class UnderAttackModel implements UnderAttackStatus {
  @Field() enabled!: boolean;
  @Field() blockedTotal!: number;
  @Field() limitedIps!: number;
  @Field(() => Int) rpm!: number;
}

/** Under Attack 应急模式的查询与控制（仅管理员，热生效、不持久化） */
@Resolver()
@UseGuards(JwtAuthGuard)
export class UnderAttackResolver {
  constructor(private readonly service: UnderAttackService) {}

  @Query(() => UnderAttackModel)
  underAttack(): UnderAttackStatus {
    return this.service.status();
  }

  @Mutation(() => UnderAttackModel)
  setUnderAttack(@Args('enabled', { type: () => Boolean }) enabled: boolean): UnderAttackStatus {
    this.service.setEnabled(enabled);
    return this.service.status();
  }
}
