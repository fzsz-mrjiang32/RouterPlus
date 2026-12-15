import { Field, Float, Int, InputType, ObjectType } from '@nestjs/graphql';

@InputType('CacheRuleInput')
export class CacheRuleInputModel {
  @Field(() => String, { nullable: true }) id?: string;
  @Field(() => String, { nullable: true }) siteId?: string | null;
  @Field(() => String, { nullable: true }) pathPrefix?: string;
  @Field(() => Boolean, { nullable: true }) enabled?: boolean;
  @Field(() => Int, { nullable: true }) ttlSeconds?: number;
  @Field(() => String, { nullable: true }) queryMode?: string;
  @Field(() => String, { nullable: true }) queryAllow?: string;
  @Field(() => String, { nullable: true }) varyMode?: string;
  @Field(() => Int, { nullable: true }) staleSeconds?: number;
  @Field(() => Int, { nullable: true }) priority?: number;
}

@ObjectType('CacheRule')
export class CacheRuleModel {
  @Field() id!: string;
  @Field(() => String, { nullable: true }) siteId?: string | null;
  @Field() pathPrefix!: string;
  @Field() enabled!: boolean;
  @Field(() => Int) ttlSeconds!: number;
  @Field() queryMode!: string;
  @Field() queryAllow!: string;
  @Field() varyMode!: string;
  @Field(() => Int) staleSeconds!: number;
  @Field(() => Int) priority!: number;
}

@ObjectType('CacheStats')
export class CacheStatsModel {
  @Field(() => Int) hits!: number;
  @Field(() => Int) misses!: number;
  @Field(() => Int) evictions!: number;
  @Field(() => Int) currentEntries!: number;
  @Field(() => Float) currentBytes!: number;
  @Field(() => Int) staleHits!: number;
}

@ObjectType('CacheEntry')
export class CacheEntryModel {
  @Field() key!: string;
  @Field(() => String, { nullable: true }) siteId?: string | null;
  @Field(() => Int) status!: number;
  @Field(() => Int) sizeBytes!: number;
  @Field(() => Int) storedAt!: number;
  @Field(() => Int) expiresAt!: number;
  @Field(() => Int, { nullable: true }) hitCount?: number | null;
  @Field(() => Float, { nullable: true }) lastHitAt?: number | null;
}
