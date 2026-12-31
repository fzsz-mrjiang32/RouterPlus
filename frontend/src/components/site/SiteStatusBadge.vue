<script setup lang="ts">
import { computed } from 'vue'
import { NTag, NTooltip } from 'naive-ui'

/**
 * 站点状态：能访问 / 未就绪 / 已停用，以及 HTTPS 与 Host 冲突提示。
 * 文案只陈述有数据支持的状态；「没有访问记录」不等于「访问不通」。
 */
const props = withDefaults(
  defineProps<{
    enabled?: boolean
    ready?: boolean
    hasCert?: boolean
    tlsListen?: boolean
    conflictWith?: string
    httpsOnly?: boolean
  }>(),
  {
    enabled: true,
    ready: true,
    hasCert: false,
    tlsListen: false,
    conflictWith: '',
    httpsOnly: false,
  },
)

const status = computed(() =>
  !props.enabled
    ? { label: '已停用', type: 'default' as const, tip: '站点已停用，请求不会交给它' }
    : !props.ready
      ? { label: '未就绪', type: 'warning' as const, tip: '目录不存在或没有 index.html' }
      : { label: '能访问', type: 'success' as const, tip: '配置自洽；最近有没有请求看流量记录' },
)

const https = computed(() =>
  !props.tlsListen
    ? { label: 'TLS 未启用', type: 'warning' as const, tip: 'rp.toml 的 tls_listen 为空，证书签了也用不上' }
    : props.hasCert
      ? { label: '有证书', type: 'success' as const, tip: '已匹配到证书' }
      : { label: '无证书', type: 'warning' as const, tip: '这个站点还没有匹配的证书' },
)
</script>

<template>
  <div class="badges">
    <n-tooltip trigger="hover">
      <template #trigger>
        <n-tag size="tiny" :bordered="false" :type="status.type">{{ status.label }}</n-tag>
      </template>
      {{ status.tip }}
    </n-tooltip>

    <n-tooltip v-if="!httpsOnly" trigger="hover">
      <template #trigger>
        <n-tag size="tiny" :bordered="false" :type="https.type">{{ https.label }}</n-tag>
      </template>
      {{ https.tip }}
    </n-tooltip>

    <n-tooltip v-if="conflictWith" trigger="hover">
      <template #trigger>
        <n-tag size="tiny" :bordered="false" type="error">Host 冲突</n-tag>
      </template>
      {{ conflictWith }}
    </n-tooltip>
  </div>
</template>

<style scoped>
.badges { display: flex; flex-wrap: wrap; gap: var(--sp-1); align-items: center; }
</style>
