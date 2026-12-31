<script setup lang="ts">
/** 统一卡片容器：标题 / 副标题 / 右侧动作 / #extra / #footer。 */
withDefaults(
  defineProps<{
    title?: string
    subtitle?: string
  }>(),
  { title: '', subtitle: '' },
)
</script>

<template>
  <section class="panel">
    <header v-if="title || $slots.extra" class="panel-head">
      <div>
        <div v-if="title" class="section-title">{{ title }}</div>
        <div v-if="subtitle" class="panel-sub">{{ subtitle }}</div>
      </div>
      <slot name="extra" />
    </header>
    <slot />
    <footer v-if="$slots.footer" class="panel-foot"><slot name="footer" /></footer>
  </section>
</template>

<style scoped>
.panel-foot {
  margin-top: var(--sp-3);
  padding-top: var(--sp-3);
  border-top: 1px solid var(--line-soft);
}
</style>
