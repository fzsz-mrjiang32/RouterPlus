<script setup lang="ts">
/**
 * 会话操作下拉菜单（v0.10.3）。
 *
 * 历史问题：桌面用 5 个平铺 NButton、手机用 5 个平铺 btn，两套实现各写一遍，
 * 逻辑漂移风险高；「注销（从列表删除）」混在按钮堆里没有独立语义，用户找不到。
 *
 * 现在统一为一个「更多操作」下拉：
 * - 桌面 / 手机共用同一份菜单定义；
 * - 危险操作（封禁 / 注销）排在末尾并标红；
 * - 注销加 trash-2 图标，语义独立于「退出登录」。
 */
import { computed, h } from 'vue';
import { NDropdown } from 'naive-ui';
import type { DropdownOption } from 'naive-ui';
import LucideIcon from './LucideIcon.vue';
import { t } from '../i18n';
import type { SessionRow } from '../types';

const props = defineProps<{
  row: SessionRow;
  /** 该行有请求在飞（禁用全部项） */
  busy: boolean;
}>();

const emit = defineEmits<{ command: [string] }>();

interface ActionItem {
  key: string;
  label: string;
  icon: string;
  /** 危险操作：红色 + 分隔线之上 */
  danger?: boolean;
  disabled?: boolean;
}

const items = computed<ActionItem[]>(() => {
  const list: ActionItem[] = [
    { key: 'detail', label: t('sessions.detail'), icon: 'scroll-text' },
    { key: 'credentials', label: t('credentials.title'), icon: 'eye' },
    { key: 'traffic', label: t('batch.viewTraffic'), icon: 'activity' },
  ];
  if (props.row.banned) {
    list.push({
      key: 'unban',
      label: t('sessions.unban'),
      icon: 'rotate-ccw',
      disabled: !props.row.deviceKey,
    });
  } else {
    list.push({
      key: 'ban',
      label: t('sessions.ban'),
      icon: 'trash-2',
      danger: true,
      disabled: !props.row.deviceKey,
    });
  }
  list.push({
    key: 'revoke',
    label: t('sessions.revoke'),
    icon: 'x',
    danger: true,
  });
  return list;
});

const options = computed<DropdownOption[]>(() =>
  items.value.map((item, idx) => ({
    key: item.key,
    disabled: item.disabled || props.busy,
    render: () =>
      h(
        'div',
        {
          class: ['session-menu-item', item.danger ? 'is-danger' : '', idx > 0 && items.value[idx].danger && !items.value[idx - 1].danger ? 'is-split' : ''],
        },
        [
          h(LucideIcon, { name: item.icon, size: 13 }),
          h('span', null, item.label),
        ],
      ),
  })),
);

function onSelect(key: string): void {
  emit('command', key);
}
</script>

<template>
  <NDropdown trigger="click" placement="bottom-end" :options="options" :disabled="busy" @select="onSelect">
    <button
      class="btn btn--sm session-actions-trigger"
      type="button"
      :disabled="busy"
      :title="t('sessions.actions')"
      :aria-label="t('sessions.actions')"
    >
      <LucideIcon name="ellipsis" :size="14" />
    </button>
  </NDropdown>
</template>

<style scoped>
.session-actions-trigger {
  padding: 2px var(--sp-2);
  line-height: 1;
}
</style>

<style>
/* Naive UI 下拉菜单是 teleport 到 body 的，不能用 scoped */
.session-menu-item {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-1) var(--sp-3);
  font-size: var(--text-md);
  color: var(--ink-2);
  white-space: nowrap;
}
.session-menu-item.is-danger {
  color: var(--danger, #d9534f);
  border-top: 1px solid var(--line);
  margin-top: 2px;
}
.n-dropdown-option-body--active .session-menu-item.is-danger,
.n-dropdown-option-body:hover .session-menu-item.is-danger {
  background: var(--danger-8, rgba(217, 83, 79, 0.08));
}
.session-menu-item.is-split {
  margin-top: 4px;
}
</style>
