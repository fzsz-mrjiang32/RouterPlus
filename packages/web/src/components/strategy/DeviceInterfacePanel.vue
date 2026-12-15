<script setup lang="ts">
/**
 * 设备接口白名单编辑器（v0.9.8）。
 *
 * 客户端 SafeController.updateSafeSwitchList() 先把 72 项全部置为「禁用」，
 * 再把 deviceInterfaceFlagList 里出现的 id 置为「可用」。所以勾选 = 允许使用，
 * 全不勾 = 72 项全部锁死——这是本面板最危险的误操作，必须用醒目提示。
 */
import { computed } from 'vue';
import { NAlert, NButton, NCollapse, NCollapseItem, NSwitch } from 'naive-ui';
import type { StrategyCatalog } from '../../types';
import { t } from '../../i18n';

const props = defineProps<{
  catalog: StrategyCatalog['deviceInterface'] | null;
  modelValue: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

/** 与服务端 parseDeviceInterfaceFlagList 对齐：非法项丢弃、去重、空=全禁用 */
function parseAllowed(raw: unknown): Set<number> {
  const text = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
  const out = new Set<number>();
  if (!text) return out;
  for (const part of text.split(',')) {
    const n = Number.parseInt(part.trim(), 10);
    if (Number.isFinite(n) && n >= (props.catalog?.idMin ?? 1000) && n <= (props.catalog?.idMax ?? 1071)) {
      out.add(n);
    }
  }
  return out;
}

const allowed = computed(() => parseAllowed(props.modelValue));
const total = computed(() => props.catalog?.count ?? 72);
const allowedCount = computed(() => allowed.value.size);
const isEmpty = computed(() => allowed.value.size === 0);

function idAllowed(id: number): boolean {
  return allowed.value.has(id);
}

function toggle(id: number, checked: boolean): void {
  const next = new Set(allowed.value);
  if (checked) next.add(id);
  else next.delete(id);
  emit('update:modelValue', [...next].sort((a, b) => a - b).join(','));
}

function setAll(checked: boolean): void {
  const next = new Set<number>();
  if (checked) {
    for (const group of props.catalog?.groups ?? []) {
      for (const sw of group.switches) next.add(sw.id);
    }
  }
  emit('update:modelValue', [...next].sort((a, b) => a - b).join(','));
}
</script>

<template>
  <div class="di-panel">
    <div class="di-top">
      <p class="di-tip">{{ t('strategy.deviceInterfaceTip') }}</p>
      <div class="di-summary">
        <span class="di-count" :class="{ 'di-count--warn': isEmpty }">
          {{ allowedCount }} / {{ total }}
        </span>
        <NButton size="small" quaternary type="primary" @click="setAll(true)">{{ t('strategy.selectAll') }}</NButton>
        <NButton size="small" quaternary @click="setAll(false)">{{ t('strategy.clearAll') }}</NButton>
      </div>
    </div>

    <NAlert
      v-if="isEmpty"
      type="warning"
      :closable="false"
      :title="t('strategy.deviceInterfaceEmpty')"
      class="di-alert"
    />

    <NCollapse v-if="catalog" class="di-groups" :default-expanded-names="['debug']">
      <NCollapseItem v-for="g in catalog.groups" :key="g.key" :name="g.key">
        <template #header>
          <span class="di-group-title">{{ g.label }}</span>
          <span class="di-group-count">
            {{ g.switches.filter((s) => idAllowed(s.id)).length }} / {{ g.switches.length }}
          </span>
        </template>
        <div class="di-switches">
          <label v-for="s in g.switches" :key="s.id" class="di-switch-item" :class="{ on: idAllowed(s.id) }">
            <NSwitch :value="idAllowed(s.id)" size="small" @update:value="(v: unknown) => toggle(s.id, Boolean(v))" />
            <span class="di-switch-label">{{ s.label }}</span>
            <span class="di-switch-id">{{ s.id }}</span>
          </label>
        </div>
      </NCollapseItem>
    </NCollapse>
    <div v-else class="di-loading">{{ t('common.loading') }}</div>
  </div>
</template>

<style scoped>
.di-panel {
  padding: var(--sp-1) 0 var(--sp-3);
}
.di-top {
  display: flex;
  align-items: flex-start;
  gap: var(--sp-3);
  justify-content: space-between;
}
.di-tip {
  font-size: var(--text-sm);
  color: var(--text-2);
  margin: 2px 0 8px;
  line-height: 1.6;
}
.di-summary {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-shrink: 0;
}
.di-count {
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  color: #0f7b53;
  border: 1px solid #c6e7d8;
  background: #f1faf6;
  border-radius: 999px;
  padding: 2px var(--sp-3);
}
.di-count--warn {
  color: #b42318;
  border-color: #f4c7c3;
  background: #fdf2f1;
}
.di-alert {
  margin-bottom: 10px;
}
.di-groups {
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
}
.di-group-title {
  font-size: var(--text-sm);
  font-weight: 600;
}
.di-group-count {
  margin-left: 10px;
  font-size: var(--text-xs);
  color: var(--text-3);
}
.di-switches {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: var(--sp-2);
  padding: 2px var(--sp-1) var(--sp-2);
}
.di-switch-item {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  padding: var(--sp-1) var(--sp-2);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background 0.16s ease, border-color 0.16s ease;
}
.di-switch-item:hover {
  background: var(--hover-bg);
  border-color: var(--hover-line);
}
.di-switch-item.on {
  border-color: #c6e7d8;
  background: #f1faf6;
}
.di-switch-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.di-switch-id {
  font-size: var(--text-2xs);
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.di-loading {
  font-size: var(--text-sm);
  color: var(--text-3);
  padding: var(--sp-5);
}
</style>
