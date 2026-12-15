<script setup lang="ts">
/**
 * v0.11.4：IP 封禁独立设置项。
 *
 * 原先封禁列表混在「设置 → 插件」页里（security.ipban 插件下方），
 * 与插件配置的语义混在一起，运维要翻两层才能封一个 IP。
 * 这里单列为一个设置分类：默认处置方式 + 封禁列表 + 新增/解封。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { NInput, NSelect } from 'naive-ui';
import { ElMessage } from '../ui/feedback';
import { gql } from '../api';
import { t } from '../i18n';
import { formatTime } from '../utils/time';

interface BannedIp {
  id: string;
  ip: string;
  reason?: string | null;
  createdAt: string;
  expiresAt?: string | null;
}

const rows = ref<BannedIp[]>([]);
const loading = ref(false);
const busy = ref(false);
const form = reactive({ ip: '', reason: '', expiresAt: '', method: 'drop' });

/** 处置方式下拉（Naive NSelect options，label 跟随语言） */
const methodOptions = computed(() => [
  { label: t('ipBan.methodDrop'), value: 'drop' },
  { label: t('ipBan.method403'), value: 'status403' },
]);

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ bannedIps: BannedIp[] }>(
      `query { bannedIps { id ip reason createdAt expiresAt } }`,
    );
    rows.value = data.bannedIps ?? [];
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

async function ban(): Promise<void> {
  const ip = form.ip.trim();
  if (!ip) {
    ElMessage.warning(t('ipBan.ipRequired'));
    return;
  }
  busy.value = true;
  try {
    await gql(
      `mutation($ip: String!, $reason: String, $expiresAt: DateTime, $method: String) {
        banIp(ip: $ip, reason: $reason, expiresAt: $expiresAt, method: $method) { id }
      }`,
      {
        ip,
        reason: form.reason || null,
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
        method: form.method,
      },
    );
    ElMessage.success(t('common.saved'));
    Object.assign(form, { ip: '', reason: '', expiresAt: '' });
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = false;
  }
}

async function unban(ip: string): Promise<void> {
  try {
    await gql(`mutation($ip: String!) { unbanIp(ip: $ip) }`, { ip });
    ElMessage.success(t('common.saved'));
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="group">
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('ipBan.defaultMethod') }}</div>
          <div class="row-hint">{{ t('ipBan.defaultMethodHint') }}</div>
        </div>
        <NSelect v-model:value="form.method" :options="methodOptions" style="width: 190px" />
      </div>
    </div>

    <div class="group">
      <div class="waf-head">
        <div class="row-label">{{ t('ipBan.listTitle') }}</div>
        <div class="row-hint">{{ t('ipBan.listHint') }}</div>
      </div>

      <div class="ban-form">
        <NInput v-model:value="form.ip" :placeholder="t('ipBan.ipPlaceholder')" class="w-ip mono" />
        <NInput v-model:value="form.reason" :placeholder="t('ipBan.reasonPlaceholder')" class="w-reason" />
        <NInput v-model:value="form.expiresAt" :placeholder="t('ipBan.expiresPlaceholder')" class="w-expire" />
        <button class="btn btn--primary" :disabled="busy || !form.ip.trim()" @click="ban">
          {{ t('ipBan.ban') }}
        </button>
      </div>

      <p v-if="loading" class="foot-hint">{{ t('common.loading') }}</p>
      <p v-else-if="rows.length === 0" class="foot-hint">{{ t('ipBan.empty') }}</p>
      <div v-for="row in rows" :key="row.id" class="row-item">
        <div class="row-main">
          <div class="row-label mono">{{ row.ip }}</div>
          <div class="row-hint">
            {{ row.reason || t('ipBan.noReason') }}
            · {{ t('ipBan.bannedAt') }} {{ formatTime(row.createdAt) }}
            <template v-if="row.expiresAt"> · {{ t('ipBan.expiresAt') }} {{ formatTime(row.expiresAt) }}</template>
          </div>
        </div>
        <button class="btn btn--sm" @click="unban(row.ip)">{{ t('ipBan.unban') }}</button>
      </div>
    </div>

    <p class="foot-hint">{{ t('ipBan.tip') }}</p>
  </div>
</template>

<style scoped>
.ban-form {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  padding: var(--sp-3) 0 var(--sp-1);
}
.w-ip {
  width: 190px;
}
.w-reason {
  width: 220px;
}
.w-expire {
  width: 230px;
}
.mono {
  font-family: var(--mono);
}
@media (max-width: 560px) {
  .w-ip,
  .w-reason,
  .w-expire {
    width: 100%;
  }
}
</style>
