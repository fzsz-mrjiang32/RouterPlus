<script setup lang="ts">
/**
 * 「Workers & Pages」合并页（v2.0.0-a14）。
 *
 * Workers（请求期脚本）与 Pages（静态站点兜底）同属"挂到路由上的扩展能力"，
 * 原来在路由页占两个平级 Tab，排查一个路由为什么这么返回要来回切。
 * 合并为一个导航入口，页内 ?kind=workers|pages 两个子分区，功能一行不删。
 *
 * Workers 脚本由后端独立 worker_threads 线程池执行（独立事件循环 + vm 沙箱 +
 * 超时 terminate），不占用主数据面事件循环；Pages 走 PageService 的文件系统匹配。
 */
import { defineAsyncComponent } from 'vue';
import SectionTabs from '../components/SectionTabs.vue';
import { useQueryTab } from '../composables/useQueryTab';

const WorkersView = defineAsyncComponent(() => import('./WorkersView.vue'));
const PagesPanel = defineAsyncComponent(() => import('../components/PagesPanel.vue'));

const VIEWS = ['workers', 'pages'] as const;
const kind = useQueryTab('kind', VIEWS, 'workers');

const TABS = [
  { to: '/site-routing?view=route&tab=workers&kind=workers', key: 'rp.workers.title' },
  { to: '/site-routing?view=route&tab=workers&kind=pages', key: 'rp.pages.title' },
];
</script>

<template>
  <div>
    <SectionTabs :items="TABS" :active="`/site-routing?view=route&tab=workers&kind=${kind}`" />
    <WorkersView v-if="kind === 'workers'" />
    <PagesPanel v-else />
  </div>
</template>
