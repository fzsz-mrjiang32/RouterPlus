import { Args, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { API_SCOPES, ApiKeyService } from '../api-keys/api-key.service';
import { UserPolicyService } from '../user-policy/user-policy.service';
import {
  ApiKeyModel,
  ApiScopeInfoModel,
  CreateApiKeyInput,
  CreatedApiKeyModel,
  SaveUserPolicyInput,
  UserPolicyModel,
  UserPolicyPageModel,
} from './types';

/**
 * API 密钥 + 用户策略的控制台入口（v0.11.1）。
 *
 * 只给控制台用：JwtAuthGuard 保护，并且走 /graphql 的 HMAC 中间件，
 * 所以浏览器以外的调用方拿不到（它们走 /api/v1 的密钥鉴权）。
 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class ApiKeyResolver {
  constructor(
    private readonly keys: ApiKeyService,
    private readonly policies: UserPolicyService,
  ) {}

  @Query(() => [ApiKeyModel])
  apiKeys(): Promise<ApiKeyModel[]> {
    return this.keys.list() as unknown as Promise<ApiKeyModel[]>;
  }

  /** 权限清单：前端渲染勾选框用，避免前后端各写一份 */
  @Query(() => [ApiScopeInfoModel])
  apiScopes(): ApiScopeInfoModel[] {
    return API_SCOPES.map((s) => ({ id: s.id, label: s.label, hint: s.hint, group: s.group }));
  }

  @Mutation(() => CreatedApiKeyModel)
  async createApiKey(@Args('input') input: CreateApiKeyInput): Promise<CreatedApiKeyModel> {
    const { key, view } = await this.keys.create({
      name: input.name,
      scopes: input.scopes,
      note: input.note ?? null,
      expiresInDays: input.expiresInDays ?? null,
    });
    return { key, view: view as unknown as ApiKeyModel };
  }

  @Mutation(() => Boolean)
  async revokeApiKey(@Args('id', { type: () => ID }) id: string): Promise<boolean> {
    return this.keys.remove(id);
  }

  @Mutation(() => ApiKeyModel)
  async setApiKeyEnabled(
    @Args('id', { type: () => ID }) id: string,
    @Args('enabled') enabled: boolean,
  ): Promise<ApiKeyModel> {
    return (await this.keys.setEnabled(id, enabled)) as unknown as ApiKeyModel;
  }

  /** v0.11.6：改已有密钥的权限（以前只能删了重建） */
  @Mutation(() => ApiKeyModel)
  async setApiKeyScopes(
    @Args('id', { type: () => ID }) id: string,
    @Args('scopes', { type: () => [String] }) scopes: string[],
  ): Promise<ApiKeyModel> {
    return (await this.keys.setScopes(id, scopes)) as unknown as ApiKeyModel;
  }

  // ---------------------------------------------------------------- 用户策略
  @Query(() => UserPolicyPageModel)
  async userPolicies(
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('offset', { type: () => Int, nullable: true }) offset?: number,
    @Args('q', { type: () => String, nullable: true }) q?: string,
  ): Promise<UserPolicyPageModel> {
    const { items, total } = await this.policies.list(limit ?? 100, offset ?? 0, q ?? '');
    return { items: items as unknown as UserPolicyModel[], total };
  }

  @Query(() => UserPolicyModel, { nullable: true })
  async userPolicy(@Args('userName') userName: string): Promise<UserPolicyModel | null> {
    return (await this.policies.get(userName)) as unknown as UserPolicyModel | null;
  }

  @Mutation(() => UserPolicyModel)
  async saveUserPolicy(@Args('input') input: SaveUserPolicyInput): Promise<UserPolicyModel> {
    const view = await this.policies.upsert({
      userName: input.userName,
      policy: input.policyJson,
      note: input.note ?? null,
      updatedBy: 'console',
    });
    return view as unknown as UserPolicyModel;
  }

  @Mutation(() => Boolean)
  async deleteUserPolicy(@Args('userName') userName: string): Promise<boolean> {
    return this.policies.remove(userName);
  }
}
