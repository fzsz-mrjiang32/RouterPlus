<script setup lang="ts">
/**
 * 会话凭据弹窗（Q3 + F12.2）。
 *
 * 只展示「会话识别信息」：UID（accountKey，主键，置顶 mono）、userName（副行）、
 * 设备 ID、userGroupId 等。明文 token 从未落库，这里如实展示「不可查看」。
 * F12.1：渲染前套用加密串启发式过滤（存量污染长串不展示），超长值截断 + tooltip。
 */
import { computed } from 'vue';
import { NModal, NTooltip } from 'naive-ui';
import { ElMessage } from '../ui/feedback';
import { copyText } from '../api';
import CopyIcon from './CopyIcon.vue';
import { t } from '../i18n';
import { formatTime } from '../utils/time';
import { truncateIdentity } from '../utils/identity-display';
import type { SessionRow } from '../types';

const props = defineProps<{
  modelValue: boolean;
  session: SessionRow | null;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

interface CredentialField {
  key: string;
  label: string;
  value: string;
  mono: boolean;
  /** UID 主键行：置顶 + mono 强调 */
  primary?: boolean;
}

const NONE = () => t('common.none');

const fields = computed<CredentialField[]>(() => {
  const s = props.session;
  if (!s) return [];
  // F12.2：UID（accountKey）为主键置顶；userName 为副行展示
  return [
    { key: 'userId', label: t('credentials.userId'), value: truncateIdentity(s.accountKey) || NONE(), mono: true, primary: true },
    { key: 'userName', label: t('credentials.userName'), value: truncateIdentity(s.userName) || NONE(), mono: false },
    { key: 'sessionId', label: t('credentials.sessionId'), value: s.id, mono: true },
    { key: 'deviceKey', label: t('credentials.deviceKey'), value: truncateIdentity(s.deviceKey) || NONE(), mono: true },
    { key: 'userGroupId', label: t('credentials.userGroupId'), value: s.userGroupId || NONE(), mono: true },
    { key: 'source', label: t('credentials.source'), value: s.source || NONE(), mono: false },
    { key: 'lastSeenAt', label: t('credentials.lastSeenAt'), value: formatTime(s.lastSeenAt), mono: false },
    { key: 'token', label: t('credentials.token'), value: t('credentials.tokenUnavailable'), mono: false },
  ];
});

function close(): void {
  emit('update:modelValue', false);
}

async function copyAll(): Promise<void> {
  const text = fields.value.map((f) => `${f.label}: ${f.value}`).join('\n');
  await copyText(text);
  ElMessage.success(t('common.copied'));
}
</script>

<template>
  <NModal
    :show="modelValue"
    preset="card"
    :title="t('credentials.title')"
    :style="{ width: 'min(460px, 94vw)', maxWidth: '94vw' }"
    :bordered="false"
    @update:show="close"
  >
    <p class="desc">{{ t('credentials.desc') }}</p>

    <div v-if="session" class="cred-list">
      <div v-for="field in fields" :key="field.key" class="cred-row" :class="{ 'cred-row--primary': field.primary }">
        <span class="cred-label">{{ field.label }}</span>
        <!-- F12.1：超长值截断展示，全文走 tooltip（存量加密串已被过滤，不会出现长串） -->
        <NTooltip placement="top" :disabled="field.value.length <= 48">
          <template #trigger>
            <span class="cred-value" :class="{ mono: field.mono, muted: field.value === t('common.none') }">
              {{ field.value }}
            </span>
          </template>
          {{ field.value }}
        </NTooltip>
        <!-- F10.2：复制按钮图标化（aria/title 保留「复制」文案） -->
        <CopyIcon :value="field.value" :label="t('credentials.copy')" />
      </div>
    </div>

    <template #footer>
      <div class="foot">
        <button class="btn btn--sm" type="button" @click="copyAll">{{ t('credentials.copyAll') }}</button>
        <span class="grow"></span>
        <button class="btn btn--sm btn--primary" type="button" @click="close">{{ t('common.close') }}</button>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.desc {
  margin: 0 0 12px;
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--muted);
}
.cred-list {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  overflow: hidden;
}
.cred-row {
  display: grid;
  grid-template-columns: 104px minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border-bottom: 1px solid var(--line-soft);
}
.cred-row:last-child {
  border-bottom: 0;
}
/* F12.2：UID 主键行轻微强调（置顶 + 左侧 accent 线） */
.cred-row--primary {
  background: color-mix(in srgb, var(--accent) 6%, var(--surface));
  box-shadow: inset 3px 0 0 var(--accent);
}
.cred-label {
  font-size: var(--text-xs);
  color: var(--muted);
}
.cred-value {
  min-width: 0;
  font-size: var(--text-sm);
  color: var(--ink);
  word-break: break-all;
}
.cred-value.mono {
  font-family: var(--mono);
}
.cred-value.muted {
  color: var(--muted);
}
.copy-btn {
  appearance: none;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface);
  color: var(--ink-2);
  font-family: inherit;
  font-size: var(--text-xs);
  padding: 3px var(--sp-2);
  cursor: pointer;
}
.copy-btn:hover {
  background: var(--hover-bg);
  border-color: var(--hover-line);
  color: var(--accent);
}
.foot {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.grow {
  flex: 1;
}
@media (max-width: 480px) {
  .cred-row {
    grid-template-columns: 88px minmax(0, 1fr);
  }
  .copy-btn {
    grid-column: 2;
    justify-self: end;
  }
}
</style>
