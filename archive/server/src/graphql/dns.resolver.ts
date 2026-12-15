import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { BadRequestException, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CloudflareService } from '../gateway/cloudflare.service';
import { DnsRecordInput, DnsRecordModel, DnsZoneModel } from './dns.types';

/**
 * DNS 记录管理（Cloudflare）。
 *
 * 所有入口都要求登录态；API Token 只从数据库按 accountId 取，
 * 前端永远拿不到明文（dnsAccounts 只下发掩码）。
 */
@Resolver(() => DnsRecordModel)
@UseGuards(JwtAuthGuard)
export class DnsResolver {
  constructor(private readonly cf: CloudflareService) {}

  @Query(() => [DnsZoneModel])
  async dnsZones(@Args('accountId') accountId: string): Promise<DnsZoneModel[]> {
    if (!accountId) throw new BadRequestException('accountId 不能为空');
    return this.cf.listZones(accountId);
  }

  @Query(() => [DnsRecordModel])
  async dnsRecords(
    @Args('accountId') accountId: string,
    @Args('zoneId') zoneId: string,
  ): Promise<DnsRecordModel[]> {
    if (!accountId || !zoneId) throw new BadRequestException('accountId / zoneId 不能为空');
    const rows = await this.cf.listRecords(accountId, zoneId);
    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      name: r.name,
      content: r.content,
      ttl: r.ttl,
      proxied: r.proxied,
      modifiedOn: r.modifiedOn,
    }));
  }

  @Mutation(() => DnsRecordModel)
  async upsertDnsRecord(
    @Args('accountId') accountId: string,
    @Args('zoneId') zoneId: string,
    @Args('input', { type: () => DnsRecordInput }) input: DnsRecordInput,
  ): Promise<DnsRecordModel> {
    if (!accountId || !zoneId) throw new BadRequestException('accountId / zoneId 不能为空');
    if (!input.type?.trim()) throw new BadRequestException('记录类型不能为空');
    if (!input.name?.trim()) throw new BadRequestException('记录名称不能为空');
    const row = await this.cf.upsertRecord(accountId, zoneId, {
      id: input.id ?? undefined,
      type: input.type.trim().toUpperCase(),
      name: input.name.trim(),
      content: input.content ?? '',
      ttl: typeof input.ttl === 'number' ? input.ttl : undefined,
      proxied: input.proxied === true,
    });
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      content: row.content,
      ttl: row.ttl,
      proxied: row.proxied,
      modifiedOn: row.modifiedOn,
    };
  }

  @Mutation(() => Boolean)
  async deleteDnsRecord(
    @Args('accountId') accountId: string,
    @Args('zoneId') zoneId: string,
    @Args('recordId') recordId: string,
  ): Promise<boolean> {
    if (!accountId || !zoneId || !recordId) throw new BadRequestException('参数不完整');
    await this.cf.deleteRecord(accountId, zoneId, recordId);
    return true;
  }
}
