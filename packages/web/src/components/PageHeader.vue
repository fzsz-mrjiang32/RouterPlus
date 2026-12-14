<script setup lang="ts">
/**
 * 页面顶栏：标题 + 右侧操作插槽。
 * 各页面自己把刷新按钮等放进 #actions，保证布局统一。
 *
 * v2.0.0-b2 UI 重构：样式全部改为 UnoCSS 令牌化原子类。
 * 原先这些样式硬编码在 style.css 的 .page-head/.page-title 里
 * （间距、页边距与字号都是裸像素值），是「字体/间距不一致」的典型来源。
 * 现在全部走设计令牌：
 * - 间距用 gap-sp-* / mb-sp-*（4px 标尺）
 * - 字号用 text-2xl / text-sm（字号阶梯）
 * - 移动端布局用 UnoCSS 响应式变体表达，不再散落媒体查询。
 */
defineProps<{ title: string; subtitle?: string }>();
</script>

<template>
  <header class="flex flex-wrap items-start justify-between gap-sp-4 mb-sp-6 lt-md:block">
    <div class="grow lt-md:w-full">
      <h1 class="m-0 text-2xl font-700 tracking-tight text-ink">{{ title }}</h1>
      <p v-if="subtitle" class="mt-sp-2 mb-0 text-sm text-muted max-w-720px">
        {{ subtitle }}
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-sp-2 lt-md:(mt-sp-4 w-full) children:lt-md:(flex-1 flex-auto)">
      <slot name="actions"></slot>
    </div>
  </header>
</template>
