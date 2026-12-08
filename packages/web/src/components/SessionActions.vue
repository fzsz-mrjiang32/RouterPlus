<script setup lang="ts">
/**
 * 会话操作下拉菜单（v0.10.3）。
 *
 * 历史问题：桌面用 5 个平铺 el-button、手机用 5 个平铺 btn，两套实现各写一遍，
 * 逻辑漂移风险高；「注销（从列表删除）」混在按钮堆里没有独立语义，用户找不到。
 *
 * 现在统一为一个「更多操作」下拉：
 * - 桌面 / 手机共用同一份菜单定义；
 * - 危险操作（封禁 / 注销）排在末尾并标红；
 * - 注销加 trash-2 图标，语义独立于「退出登录」。
 */
import { computed } from 'vue';
import { ElDropdown, ElDropdownItem, ElDropdownMenu } from 'element-plus';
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
</script>

<template>
  <ElDropdown trigger="click" placement="bottom-end" @command="(c: string) => emit('command', c)">
    <button
      class="btn btn--sm session-actions-trigger"
      type="button"
      :disabled="busy"
      :title="t('sessions.actions')"
      :aria-label="t('sessions.actions')"
    >
      <LucideIcon name="ellipsis" :size="14" />
    </button>
    <template #dropdown>
      <ElDropdownMenu>
        <ElDropdownItem
          v-for="item in items"
          :key="item.key"
          :command="item.key"
          :disabled="item.disabled || busy"
          :class="{ 'is-danger': item.danger, 'is-split': item.danger }"
        >
          <span class="mi">
            <LucideIcon :name="item.icon" :size="13" />
            <span>{{ item.label }}</span>
          </span>
        </ElDropdownItem>
      </ElDropdownMenu>
    </template>
  </ElDropdown>
</template>

<style scoped>
.session-actions-trigger {
  padding: 2px 6px;
  line-height: 1;
}
.mi {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
/* 危险项标红 + 上方分隔线（element-plus 菜单项类名在 teleport 后仍生效） */
:deep(.el-dropdown-menu__item.is-danger) {
  color: var(--danger, #d9534f);
  border-top: 1px solid var(--line);
  margin-top: 2px;
}
:deep(.el-dropdown-menu__item.is-danger:hover) {
  background: var(--danger-8, rgba(217, 83, 79, 0.08));
}
:deep(.el-dropdown-menu__item.is-split:not(:first-child)) {
  margin-top: 4px;
}
</style>
