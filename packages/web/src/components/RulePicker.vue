<script setup lang="ts">
/**
 * 全局规则选择器（v0.10.1）。
 *
 * 目的：规则一多（几十上百条）时，靠滚动找一条规则非常低效。
 * 这里提供一个命令面板式的搜索：任意页面 Ctrl/⌘+K 唤起，输入名称 / ID / 路径 /
 * 动作的任意片段即可定位，回车直接跳到规则页并高亮该条。
 *
 * 设计取舍：
 * - 规则列表只在首次打开时拉一次（轻量字段），之后本地过滤，输入零延迟；
 * - 多关键字用空格分隔，要求全部命中（AND），比模糊打分更好预期；
 * - 不做服务端搜索：规则总量在千级以内，本地过滤足够且省一次往返。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { gql } from '../api';
import { t } from '../i18n';
import LucideIcon from './LucideIcon.vue';

export interface RulePickRow {
  id: string;
  name: string;
  enabled: boolean;
  matchPath: string;
  matchMethod: string | null;
  action: string;
}

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [boolean]; pick: [RulePickRow] }>();

const PICK_FIELDS = 'id name enabled matchPath matchMethod action';

const keyword = ref('');
const rows = ref<RulePickRow[]>([]);
const loading = ref(false);
const loaded = ref(false);
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLDivElement | null>(null);

const filtered = computed<RulePickRow[]>(() => {
  const q = keyword.value.trim().toLowerCase();
  if (!q) return rows.value.slice(0, 50);
  const tokens = q.split(/\s+/).filter(Boolean);
  return rows.value
    .filter((r) => {
      const hay = `${r.name} ${r.id} ${r.matchPath} ${r.matchMethod ?? ''} ${r.action}`.toLowerCase();
      return tokens.every((tk) => hay.includes(tk));
    })
    .slice(0, 50);
});

async function ensureLoaded(): Promise<void> {
  if (loaded.value || loading.value) return;
  loading.value = true;
  try {
    const data = await gql<{ rules: RulePickRow[] }>(`query { rules { ${PICK_FIELDS} } }`);
    rows.value = data.rules ?? [];
    loaded.value = true;
  } catch {
    // 失败不阻塞界面：保留空列表，用户可重开面板重试
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

function close(): void {
  emit('update:modelValue', false);
}

function pick(row: RulePickRow): void {
  emit('pick', row);
  close();
}

function move(delta: number): void {
  const total = filtered.value.length;
  if (total === 0) return;
  activeIndex.value = (activeIndex.value + delta + total) % total;
  void nextTick(() => {
    const box = listRef.value;
    const el = box?.querySelector<HTMLElement>(`[data-pick-index="${activeIndex.value}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  });
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    move(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    move(-1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const row = filtered.value[activeIndex.value];
    if (row) pick(row);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    close();
  }
}

// 每次打开重置状态并聚焦输入框；首次打开才拉列表
watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return;
    keyword.value = '';
    activeIndex.value = 0;
    void ensureLoaded();
    await nextTick();
    inputRef.value?.focus();
  },
);

// 关键字变化后把选中项拉回第一条，避免"看不见的选中项"
watch(keyword, () => {
  activeIndex.value = 0;
});
</script>

<template>
  <div v-if="modelValue" class="picker-mask" @click.self="close">
    <div class="picker" role="dialog" aria-modal="true" :aria-label="t('ruleSearch.title')">
      <div class="picker-head">
        <LucideIcon name="search" :size="15" />
        <input
          ref="inputRef"
          v-model="keyword"
          class="picker-input"
          type="text"
          :placeholder="t('ruleSearch.placeholder')"
          @keydown="onKeydown"
        />
        <button class="picker-esc" type="button" :title="t('common.close')" @click="close">
          <LucideIcon name="x" :size="13" />
        </button>
      </div>

      <div ref="listRef" class="picker-list">
        <p v-if="loading" class="picker-hint">{{ t('common.loading') }}</p>
        <p v-else-if="filtered.length === 0" class="picker-hint">{{ t('ruleSearch.empty') }}</p>
        <button
          v-for="(row, i) in filtered"
          :key="row.id"
          class="picker-row"
          :class="{ on: i === activeIndex, off: !row.enabled }"
          type="button"
          :data-pick-index="i"
          @mouseenter="activeIndex = i"
          @click="pick(row)"
        >
          <span class="picker-name ellipsis">{{ row.name }}</span>
          <span class="picker-meta mono ellipsis">{{ row.matchMethod || '*' }} {{ row.matchPath }}</span>
          <span class="picker-id mono">{{ row.id.slice(-6) }}</span>
        </button>
      </div>

      <div class="picker-foot">
        <span class="mono">↑↓</span>
        <span>{{ t('ruleSearch.moveHint') }}</span>
        <span class="mono">Enter</span>
        <span>{{ t('ruleSearch.pickHint') }}</span>
        <span class="mono">Esc</span>
        <span>{{ t('common.close') }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.picker-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh 16px 16px;
  background: rgba(0, 0, 0, 0.38);
  backdrop-filter: blur(2px);
}
.picker {
  display: flex;
  flex-direction: column;
  width: min(620px, 100%);
  max-height: min(70vh, 560px);
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 24px 60px -24px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}
.picker-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
}
.picker-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-1);
  font-family: inherit;
  font-size: 14px;
}
.picker-esc {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.picker-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}
.picker-hint {
  margin: 0;
  padding: 18px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--muted);
}
.picker-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) auto;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-1);
  font-family: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.picker-row.on {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}
.picker-row.off .picker-name {
  color: var(--muted);
  text-decoration: line-through;
}
.picker-meta {
  font-size: 11px;
  color: var(--muted);
}
.picker-id {
  font-size: 10.5px;
  color: var(--muted);
  opacity: 0.75;
}
.picker-foot {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 6px 10px;
  padding: 8px 14px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
}
/*
 * RP++ 移动端搜索 UI 统一：
 * - 面板接近全屏，输入区固定单行，不再被键盘提示挤成多行；
 * - 每条结果改为「标题 + 元信息」两行结构（flex），名称与路径各自省略，
 *   不再用 grid 在窄屏挤压导致多列换行；
 * - 移动端没有物理键盘，底部的 Ctrl/↑↓/Enter 提示整行隐藏（单行不换行）。
 */
@media (max-width: 640px) {
  .picker-mask {
    padding: 3vh 8px 8px;
  }
  .picker {
    max-height: min(88vh, 760px);
  }
  .picker-head {
    padding: 12px;
  }
  .picker-input {
    font-size: 16px; /* 防 iOS 聚焦时自动缩放 */
  }
  .picker-list {
    padding: 4px;
  }
  .picker-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 10px;
  }
  .picker-name {
    flex: 1 1 auto;
    min-width: 0;
  }
  .picker-meta {
    display: block;
    flex: 0 0 auto;
    max-width: 42%;
  }
  .picker-id {
    display: none; /* 窄屏省略短 ID，元信息已足够定位 */
  }
  .picker-foot {
    display: none; /* 移动端无键盘快捷键，整行隐藏，杜绝多行显示 */
  }
}
</style>
