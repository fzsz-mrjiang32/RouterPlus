import { Args, Field, ID, Int, Mutation, ObjectType, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PageService } from '../rules/page.service';
import { WorkerService } from '../traffic/worker.service';
import { ResourceService } from '../gateway/resource.service';
import { PrismaService } from '../prisma/prisma.service';
import { PluginSearchService } from '../plugins/kernel/plugin-search.service';
import {
  PageInput,
  PageModel,
  PluginSearchGroupModel,
  ResourceUsageModel,
  WorkerInput,
  WorkerModel,
  WorkerRunResultModel,
} from './types';

/** RP++ 统一 resolver：Pages / Workers / 资源占用。全部需要登录。 */
@Resolver()
@UseGuards(JwtAuthGuard)
export class RpplusResolver {
  constructor(
    private readonly pageSvc: PageService,
    private readonly workerSvc: WorkerService,
    private readonly resources: ResourceService,
    private readonly prisma: PrismaService,
    private readonly pluginSearchSvc: PluginSearchService,
  ) {}

  /* ---------------- Pages ---------------- */
  @Query(() => [PageModel])
  async pages() {
    return this.pageSvc.findAll();
  }

  @Mutation(() => [PageModel])
  async savePage(@Args('input') input: PageInput) {
    await this.pageSvc.upsert(input);
    return this.pageSvc.findAll();
  }

  @Mutation(() => [PageModel])
  async deletePage(@Args('id', { type: () => ID }) id: string) {
    await this.pageSvc.remove(id);
    return this.pageSvc.findAll();
  }

  /* ---------------- Workers ---------------- */
  @Query(() => [WorkerModel])
  async workers() {
    return this.workerSvc.findAll();
  }

  @Mutation(() => [WorkerModel])
  async saveWorker(@Args('input') input: WorkerInput) {
    await this.workerSvc.upsert(input);
    return this.workerSvc.findAll();
  }

  @Mutation(() => [WorkerModel])
  async deleteWorker(@Args('id', { type: () => ID }) id: string) {
    await this.workerSvc.remove(id);
    return this.workerSvc.findAll();
  }

  @Mutation(() => WorkerModel)
  async toggleWorker(
    @Args('id', { type: () => ID }) id: string,
    @Args('enabled') enabled: boolean,
  ) {
    return this.workerSvc.setEnabled(id, enabled);
  }

  /** 试运行：可对已保存 worker（传 id）或临时脚本（传 script）执行 */
  @Mutation(() => WorkerRunResultModel)
  async runWorker(
    @Args('id', { type: () => ID, nullable: true }) id: string | null,
    @Args('script', { type: () => String, nullable: true }) script: string | null,
    @Args('input', { type: () => String, nullable: true }) input: string | null,
  ) {
    let parsedInput: unknown = null;
    if (input && input.trim()) {
      try {
        parsedInput = JSON.parse(input);
      } catch {
        parsedInput = input;
      }
    }
    let worker: { name: string; script: string; timeoutMs?: number };
    if (id) {
      const row = await this.workerSvc.findById(id);
      if (!row) throw new Error('Worker 不存在');
      worker = { name: row.name, script: row.script, timeoutMs: row.timeoutMs };
      await this.workerSvc.recordRun(id);
    } else {
      worker = { name: 'scratch', script: script ?? '' };
    }
    // 试运行：执行 request + response 两个钩子，展示完整 flow 快照
    const result = await this.workerSvc.run(worker, parsedInput, {}, { hooks: ['request', 'response'] });
    return { ...result, flowJson: result.flow ? JSON.stringify(result.flow) : null };
  }

  /* ---------------- 全局搜索：插件扩展点 ---------------- */
  /**
   * 插件提供的搜索分组（v1.0.1）。
   *
   * 前端全局搜索会并行请求「内核资源」与这个接口：内核知道页面/规则/站点/文件，
   * 插件知道自己的私有资源（爬虫标记、DNS 记录……）。两边结果按分组拼在一起展示，
   * 插件被关掉后对应分组自然消失，不会留下点进去报「模块未启用」的死链。
   */
  @Query(() => [PluginSearchGroupModel])
  async pluginSearch(
    @Args('query', { type: () => String }) query: string,
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
  ) {
    // 上限由内核再夹一次（只能收紧不能放宽），插件无法被要求全表倒出
    return this.pluginSearchSvc.search(query, limit);
  }

  /* ---------------- 资源占用 ---------------- */
  @Query(() => ResourceUsageModel)
  resourceUsage() {
    return this.resources.snapshot();
  }

  /** Dashboard 顶栏用的一次性批量统计（页面/Worker 数量） */
  @Query(() => RpPlusStatsModel)
  async rpplusStats() {
    const [pageCount, workerCount, enabledWorkerCount] = await Promise.all([
      this.prisma.page.count(),
      this.prisma.worker.count(),
      this.prisma.worker.count({ where: { enabled: true } }),
    ]);
    return { pageCount, workerCount, enabledWorkerCount };
  }
}

@ObjectType('RpPlusStats')
class RpPlusStatsModel {
  @Field(() => Int) pageCount!: number;
  @Field(() => Int) workerCount!: number;
  @Field(() => Int) enabledWorkerCount!: number;
}
