import { Args, Int, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  IpIdentityService,
  type IpIdentityFilter,
  type IpIdentityRange,
  type IpIdentitySort,
} from '../traffic/ip-identity.service';
import { IpIdentityFilterInput, IpIdentityModel, IpIdentitySortInput } from './ip-identity.types';

/** 允许的时间范围，超出范围一律按 24h 处理 */
const RANGES: readonly IpIdentityRange[] = ['1h', '24h', '7d', '30d'];
const SORT_FIELDS: readonly IpIdentitySort['field'][] = ['lastSeen', 'count', 'ip', 'tag'];

/**
 * IP 身份页数据源。
 *
 * 封禁 / 解封复用 gateway.resolver 里已有的 banIp / unbanIp mutation，
 * 这里只负责读，不重复定义写接口。
 * F10.3：筛选/排序在服务端生效；F10.9：行内带多用户绑定全集。
 */
@Resolver(() => IpIdentityModel)
@UseGuards(JwtAuthGuard)
export class IpIdentityResolver {
  constructor(private readonly service: IpIdentityService) {}

  @Query(() => [IpIdentityModel])
  async ipIdentities(
    @Args('range', { nullable: true }) range?: string,
    @Args('keyword', { nullable: true }) keyword?: string,
    @Args('onlyBound', { type: () => Boolean, nullable: true }) onlyBound?: boolean,
    @Args('take', { type: () => Int, nullable: true }) take?: number,
    @Args('filter', { type: () => IpIdentityFilterInput, nullable: true }) filter?: IpIdentityFilterInput,
    @Args('sort', { type: () => IpIdentitySortInput, nullable: true }) sort?: IpIdentitySortInput,
  ): Promise<IpIdentityModel[]> {
    const normalized = RANGES.includes(range as IpIdentityRange) ? (range as IpIdentityRange) : undefined;
    const sortArgs = this.normalizeSort(sort);
    const rows = await this.service.list({
      range: normalized,
      keyword: keyword ?? undefined,
      onlyBound: onlyBound === true,
      filter: filter
        ? {
            ip: filter.ip ?? undefined,
            tag: filter.tag ?? undefined,
            banned: filter.banned ?? undefined,
            whitelisted: filter.whitelisted ?? undefined,
            onlyBound: filter.onlyBound ?? undefined,
            countries: Array.isArray(filter.countries) ? filter.countries : undefined,
            region: filter.region ?? undefined,
          }
        : undefined,
      sort: sortArgs,
      take: take ?? undefined,
    });
    return rows.map((r) => ({
      ip: r.ip,
      count: r.count,
      lastSeen: r.lastSeen,
      geo: r.geo,
      userName: r.userName,
      accountKey: r.accountKey,
      banned: r.banned,
      banExpiresAt: r.banExpiresAt,
      tag: r.tag,
      whitelisted: r.whitelisted,
      users: r.users,
    }));
  }

  /** 排序参数白名单：非法字段/方向一律回退默认（count desc） */
  private normalizeSort(sort?: IpIdentitySortInput): IpIdentitySort | undefined {
    if (!sort) return undefined;
    const field = SORT_FIELDS.includes(sort.field as IpIdentitySort['field'])
      ? (sort.field as IpIdentitySort['field'])
      : 'count';
    const order: IpIdentitySort['order'] = sort.order === 'asc' ? 'asc' : 'desc';
    return { field, order };
  }
}
