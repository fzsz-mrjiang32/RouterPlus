<script setup lang="ts">
/**
 * 「路由」页 —— 请求进入后怎么被处理，全部收在这一个页面里。
 *
 * 六个 Tab 平铺（Cloudflare 式的「一个产品域 = 一组平级 Tab」，不做二级嵌套）：
 *   规则     匹配条件 → 动作（改写 / mock / 拦截 / 跳转）
 *   规则组   规则的集合与批量开关
 *   WAF      访问控制（CIDR / 国家地区黑白名单）
 *   策略     可视化策略编辑器（boeyu 模块）
 *   Workers  自托管脚本运行时，挂在路径上执行
 *   Pages    托管文件夹当静态站点并入路由
 *
 * 为什么合并：这六件事在请求链上是**同一条流水线**的相邻环节
 * （匹配 → 拦截 → 改写 → 脚本 → 静态兜底），以前分散在「规则」「Workers」两个
 * 导航项里，排查「这个请求为什么返回这个」要在两个页面之间来回跳。
 *
 * 为什么平铺而不是嵌套：规则组/WAF/策略 原本是规则页的二级 Tab，
 * 再加 Workers/Pages 就会变成「Tab 里套 Tab」，窄屏下两级横向滚动条互相打架。
 * 一级平铺后每个 Tab 直达，URL 也只带一个 ?tab=。
 *
 * 旧地址全部由 router redirect 到这里（/rules、/workers、/rule-groups 等），
 * 书签与外部文档链接不会失效。
 */
import { computed, defineAsyncComponent } from 'vue';
import SectionTabs from '../components/SectionTabs.vue';
import { useQueryTab } from '../composables/useQueryTab';
import RulesView from './RulesView.vue';

/**
 * 规则列表是默认 Tab，同步加载（首屏就要用）；
 * 其余五个按需加载，避免打开「路由」页就把 Workers 编辑器、Monaco、策略编辑器
 * 全部拉下来——那是几 MB 的 JS，在低端设备上直接表现为「点导航半天没反应」。
 */
const RuleGroupsView = defineAsyncComponent(() => import('./RuleGroupsView.vue'));
const WafAccessTab = defineAsyncComponent(() => import('../components/WafAccessTab.vue'));
const StrategyView = defineAsyncComponent(() => import('./StrategyView.vue'));
const WorkersView = defineAsyncComponent(() => import('./WorkersView.vue'));
const PagesPanel = defineAsyncComponent(() => import('../components/PagesPanel.vue'));

const TABS = ['rules', 'groups', 'waf', 'strategy', 'workers', 'pages'] as const;
const pageTab = useQueryTab('tab', TABS, 'rules');

/** Tab 顺序即业务链顺序：先匹配规则，再看组、看拦截、看改写，最后是脚本与静态站点 */
const ROUTING_TABS = computed(() => [
  { to: '/routing?tab=rules', key: 'nav.rules' },
  { to: '/routing?tab=groups', key: 'nav.ruleGroups' },
  { to: '/routing?tab=waf', key: 'nav.wafAccess' },
  { to: '/routing?tab=strategy', key: 'nav.strategy' },
  { to: '/routing?tab=workers', key: 'rp.workers.title' },
  { to: '/routing?tab=pages', key: 'rp.pages.title' },
]);
</script>

<template>
  <div>
    <SectionTabs :items="ROUTING_TABS" :active="`/routing?tab=${pageTab}`" />

    <!-- 每个 Tab 用 v-if 独立挂载：切走即卸载，避免六个面板的表格、图表、编辑器
         同时常驻内存（规则列表 + WAF 名单 + Workers 脚本 + Pages 列表叠加起来很可观）。
         代价是切回来会重新拉一次列表——这些接口都是本地 SQLite，毫秒级，可接受。 -->
    <RulesView v-if="pageTab === 'rules'" />
    <RuleGroupsView v-else-if="pageTab === 'groups'" />
    <WafAccessTab v-else-if="pageTab === 'waf'" />
    <StrategyView v-else-if="pageTab === 'strategy'" />
    <WorkersView v-else-if="pageTab === 'workers'" />
    <PagesPanel v-else-if="pageTab === 'pages'" />
  </div>
</template>
