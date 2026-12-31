<script setup lang="ts">
/** 统一空状态：图标 + 一句说明 + 0~2 个动作按钮；桌面与手机逐字相同。 */
import { Inbox } from '@lucide/vue'
import { NButton } from 'naive-ui'

export interface EmptyAction {
  label: string
  primary?: boolean
  onClick: () => void
}

withDefaults(
  defineProps<{
    title: string
    description?: string
    actions?: EmptyAction[]
  }>(),
  { description: '', actions: () => [] },
)
</script>

<template>
  <div class="empty-state">
    <span class="empty-icon"><Inbox :size="24" :stroke-width="1.6" /></span>
    <div class="empty-title">{{ title }}</div>
    <p v-if="description" class="empty-desc">{{ description }}</p>
    <div v-if="actions.length" class="empty-actions">
      <n-button
        v-for="a in actions"
        :key="a.label"
        :type="a.primary ? 'primary' : 'default'"
        :secondary="!a.primary"
        size="small"
        @click="a.onClick"
      >
        {{ a.label }}
      </n-button>
    </div>
    <slot />
  </div>
</template>

<style scoped>
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--sp-2);
  padding: var(--sp-7) var(--sp-4);
  border: 1px dashed var(--line);
  border-radius: var(--r-card);
  background: var(--surface);
}
.empty-icon {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-tile);
  background: var(--field);
  color: var(--muted);
}
.empty-title {
  font-size: var(--fs-lg);
  font-weight: 600;
  color: var(--ink);
}
.empty-desc {
  margin: 0;
  max-width: 460px;
  font-size: var(--fs-sm);
  color: var(--muted);
}
.empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--sp-2);
  margin-top: var(--sp-2);
}
@media (max-width: 900px) {
  .empty-state { padding: var(--sp-5) var(--sp-3); }
  .empty-actions { width: 100%; }
  .empty-actions :deep(.n-button) { flex: 1 1 auto; }
}
</style>
