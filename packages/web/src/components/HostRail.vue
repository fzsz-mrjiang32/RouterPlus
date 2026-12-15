<script setup lang="ts">
/**
 * F10.4 CF 式流量详情布局：左侧竖排 2~3 个主机小图标（≈24px 级），
 * 替代原「总览/客户端到代理/代理到源站」三个 Tab 按钮。
 * - 图标：总览 / 客户端 / 代理 / 源站（源站仅在 hasUpstream 时渲染）。
 * - 点击切换右侧详情；选中态高亮；切换不丢失右侧折叠/展开状态
 *   （状态在 TrafficDrawer 按 hop × block 保存，与 rail 无关）。
 */
import { computed } from 'vue';
import LucideIcon from './LucideIcon.vue';
import { t } from '../i18n';
import { TRAFFIC_NODE_ICONS, clientIconOf } from '../utils/traffic-display';

const props = defineProps<{
  /** 当前选中主体 */
  modelValue: 'overview' | 'client' | 'origin';
  /** 是否有源站（false 时源站图标不渲染） */
  hasUpstream: boolean;
  /** 请求头：用于按 UA 选手机/电脑图标，与概览节点卡保持同一图标 */
  headers?: string | null;
}>();

const emit = defineEmits<{ 'update:modelValue': ['overview' | 'client' | 'origin'] }>();

interface RailItem {
  key: 'overview' | 'client' | 'origin';
  icon: string;
  label: string;
}

/** 图标名为 LucideIcon 字典里的 lucide 图标名 */
const items = computed<RailItem[]>(() => {
  // v0.11.4：图标全部取自 TRAFFIC_NODE_ICONS / clientIconOf，与概览节点卡一致
  const base: RailItem[] = [
    { key: 'overview', icon: TRAFFIC_NODE_ICONS.overview, label: t('detail.tabOverview') },
    { key: 'client', icon: clientIconOf(props.headers), label: t('detail.client') },
  ];
  if (props.hasUpstream) {
    base.push({ key: 'origin', icon: TRAFFIC_NODE_ICONS.origin, label: t('overview.origin') });
  }
  return base;
});

function pick(key: RailItem['key']): void {
  emit('update:modelValue', key);
}
</script>

<template>
  <nav class="host-rail" aria-label="detail panels">
    <button
      v-for="item in items"
      :key="item.key"
      class="rail-btn"
      type="button"
      :class="{ on: modelValue === item.key }"
      :title="item.label"
      :aria-label="item.label"
      :aria-pressed="modelValue === item.key"
      @click="pick(item.key)"
    >
      <!-- LucideIcon 按名字渲染；rail 图标保持 22px 内宽（≈24px 触达图标 + padding） -->
      <LucideIcon :name="item.icon" :size="18" />
      <span class="rail-dot" aria-hidden="true"></span>
    </button>
  </nav>
</template>

<style scoped>
.host-rail {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
  flex: none;
  padding-top: 2px;
}
.rail-btn {
  position: relative;
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  -webkit-tap-highlight-color: transparent;
}
.rail-btn:hover {
  color: var(--ink-2);
  background: var(--hover-bg, var(--field));
}
.rail-btn.on {
  color: var(--accent);
  border-color: var(--accent-24);
  background: var(--accent-8);
}
/* 选中态左缘小条 */
.rail-dot {
  position: absolute;
  left: -1px;
  top: 8px;
  bottom: 8px;
  width: 2px;
  border-radius: 999px;
  background: transparent;
}
.rail-btn.on .rail-dot {
  background: var(--accent);
}

@media (max-width: 560px) {
  .rail-btn {
    width: 30px;
    height: 30px;
  }
}
</style>
