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
 * 其余按需加载，避免打开「路由」页就把 Workers 编辑器、Monaco、策略编辑器
 * 全部拉下来——那是几 MB 的 JS，在低端设备上直接表现为「点导航半天没反应」。
 * v2.0.0-a14：规则组/WAF 已收敛进规则页弹窗，Pages 并入 Workers（Task 116）。
 */
const StrategyView = defineAsyncComponent(() => import('./StrategyView.vue'));
const WorkersPagesView = defineAsyncComponent(() => import('./WorkersPagesView.vue'));

// v2.0.0-a14：规则/规则组/WAF 统一为「规则」菜单（规则组内弹窗管理、WAF 策略弹窗新建），
// Workers 与 Pages 合并（见 Task 116）。Tab 从 6 个收敛为 3 个。
// 旧 ?tab=groups|waf|pages 仍被识别并回退到规则页，书签不失效。
const TABS = ['rules', 'groups', 'waf', 'strategy', 'workers', 'pages'] as const;
const pageTab = useQueryTab('tab', TABS, 'rules');

const ROUTING_TABS = computed(() => [
  { to: '/site-routing?view=route&tab=rules', key: 'nav.rules' },
  { to: '/site-routing?view=route&tab=strategy', key: 'nav.strategy' },
  { to: '/site-routing?view=route&tab=workers', key: 'rp.workers.title' },
]);
</script>

<template>
  <div>
    <SectionTabs :items="ROUTING_TABS" :active="`/site-routing?view=route&tab=${pageTab}`" />

    <!-- 每个 Tab 用 v-if 独立挂载：切走即卸载，避免六个面板的表格、图表、编辑器
         同时常驻内存（规则列表 + WAF 名单 + Workers 脚本 + Pages 列表叠加起来很可观）。
         代价是切回来会重新拉一次列表——这些接口都是本地 SQLite，毫秒级，可接受。 -->
    <!-- groups/waf 已收敛进规则页弹窗；pages 将并入 workers（Task 116）。
         旧书签 ?tab=groups|waf|pages 统一回退到规则页，不再有独立面板。 -->
    <RulesView v-if="pageTab === 'rules' || pageTab === 'groups' || pageTab === 'waf' || pageTab === 'pages'" />
    <StrategyView v-else-if="pageTab === 'strategy'" />
    <WorkersPagesView v-else-if="pageTab === 'workers'" />
  </div>
</template>
