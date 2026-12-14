<script setup lang="ts">
/**
 * 「站点与路由」页 —— 站点接入与请求处理合并为同一个导航项（v2.0.0-a14）。
 *
 * 两个主分区（?view=site|route），各自复用既有视图，功能一行不删：
 *   site 站点：站点 / 证书 / 身份模块 / 端口 / DNS（GatewayView 的 5 个 Tab）
 *   route 路由：规则 / 策略 / Workers&Pages（RoutingView，见 Task 115/116 收敛）
 *
 * 为什么合并：站点接入（域名/证书/端口）与路由处理（匹配/拦截/改写）在排查
 * 「某个请求为什么这么返回」时是同一条链路，原来分两个导航项来回跳。
 *
 * 主分区状态走 URL query（?view=），刷新/分享/前进后退都保持位置；
 * 子分区（?tab=）由内嵌视图各自管理，通过 URL 透传，互不干扰。
 */
import { defineAsyncComponent } from 'vue';
import SectionTabs from '../components/SectionTabs.vue';
import { useQueryTab } from '../composables/useQueryTab';
import GatewayView from './GatewayView.vue';

// 路由视图按需加载（含 Monaco / 策略编辑器，避免打开站点页就拉几 MB）
const RoutingView = defineAsyncComponent(() => import('./RoutingView.vue'));

const VIEWS = ['site', 'route'] as const;
const view = useQueryTab('view', VIEWS, 'site');

const MAIN_TABS = [
  { to: '/site-routing?view=site', key: 'nav.siteRoutingSites' },
  { to: '/site-routing?view=route', key: 'nav.siteRoutingRoutes' },
];
</script>

<template>
  <div>
    <SectionTabs :items="MAIN_TABS" :active="`/site-routing?view=${view}`" />
    <GatewayView v-if="view === 'site'" />
    <RoutingView v-else />
  </div>
</template>
