<script setup lang="ts">
/**
 * 页面顶栏：标题 + 右侧操作插槽。
 * 各页面自己把刷新按钮等放进 #actions，保证布局统一。
 */
defineProps<{ title: string; subtitle?: string }>();
</script>

<template>
  <header class="page-head">
    <div class="grow">
      <h1 class="page-title">{{ title }}</h1>
      <p v-if="subtitle" class="page-sub">{{ subtitle }}</p>
    </div>
    <div class="head-actions">
      <slot name="actions"></slot>
    </div>
  </header>
</template>
