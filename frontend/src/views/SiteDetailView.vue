<script setup lang="ts">
/**
 * 站点概览（Cloudflare 式作用域的第一页）。
 * 进入某个站点后，左侧导航只剩站点内的东西；这里给入口与关键信息。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NAlert, NButton, NCard, NDescriptions, NDescriptionsItem, NGrid, NGi, NSpace, NTag } from 'naive-ui'
import { api, type Site } from '../api'

const route = useRoute()
const router = useRouter()
const siteId = computed(() => Number(route.params.id ?? 0))
const isGlobal = computed(() => siteId.value === 0)
const site = ref<Site | null>(null)
const counts = ref({ rules: 0, waf: 0, certs: 0 })

async function load() {
  const [rules, waf, certs] = await Promise.all([api.listRules(), api.listWaf(), api.listCerts()])
  const scope = isGlobal.value ? null : siteId.value
  counts.value.rules = rules.filter((r) => (scope === null ? r.siteId == null : r.siteId === scope)).length
  counts.value.waf = waf.filter((w) => (scope === null ? w.siteId == null : w.siteId === scope)).length
  const names = new Set((site.value?.serverNames ?? []).map((n) => n.toLowerCase()))
  counts.value.certs = scope === null ? certs.length : certs.filter((c) => names.has(c.domain.toLowerCase())).length
  site.value = isGlobal.value ? null : await api.getSite(siteId.value)
}

function go(name: string) {
  router.push({ name, params: { id: String(siteId.value) } })
}

onMounted(load)
watch(siteId, load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">{{ isGlobal ? '全局配置' : site?.name ?? `站点 #${siteId}` }}</h2>
        <div class="page-sub">
          {{ isGlobal ? '这里的规则与 WAF 对所有站点生效；站点自己配了同类规则时站点优先' : '站点内的规则 / WAF / 证书；没配的继承全局' }}
        </div>
      </div>
      <n-button v-if="isGlobal" tertiary @click="router.push('/sites')">回到站点列表</n-button>
    </div>

    <n-alert v-if="!isGlobal && site" :bordered="false" class="mb-12px">
      上游 {{ site.upstreamScheme }}://{{ site.upstreamHost }}:{{ site.upstreamPort }}{{ site.upstreamPath }}
      · Host {{ site.serverNames.length ? site.serverNames.join(', ') : '兜底站点' }}
      · 缓存 {{ site.cacheEnabled ? `开（TTL ${site.cacheTtl}s）` : '关' }}
    </n-alert>

    <n-grid :cols="3" :x-gap="12" :y-gap="12" responsive="screen" item-responsive>
      <n-gi span="3 m:1">
        <n-card :bordered="false" size="small" hoverable @click="go('site-rules')">
          <div class="stat-label">规则</div>
          <div class="stat-value">{{ counts.rules }}</div>
          <n-space justify="end"><n-button text type="primary">管理 →</n-button></n-space>
        </n-card>
      </n-gi>
      <n-gi span="3 m:1">
        <n-card :bordered="false" size="small" hoverable @click="go('site-waf')">
          <div class="stat-label">WAF</div>
          <div class="stat-value">{{ counts.waf }}</div>
          <n-space justify="end"><n-button text type="primary">管理 →</n-button></n-space>
        </n-card>
      </n-gi>
      <n-gi span="3 m:1">
        <n-card :bordered="false" size="small" hoverable @click="go('site-certs')">
          <div class="stat-label">证书</div>
          <div class="stat-value">{{ counts.certs }}</div>
          <n-space justify="end"><n-button text type="primary">查看 →</n-button></n-space>
        </n-card>
      </n-gi>
    </n-grid>

    <n-card :bordered="false" size="small" class="mt-12px">
      <template #header>作用域说明</template>
      <n-descriptions :column="1" size="small" label-placement="left">
        <n-descriptions-item label="当前作用域">
          <n-tag size="small" :bordered="false" :type="isGlobal ? 'warning' : 'success'">
            {{ isGlobal ? '全局（所有站点继承）' : `站点 #${siteId}` }}
          </n-tag>
        </n-descriptions-item>
        <n-descriptions-item label="匹配顺序">
          站点内规则 → 全局规则；同层按 priority 升序 → 路径更具体 → id
        </n-descriptions-item>
        <n-descriptions-item label="流量">
          <n-button text type="primary" @click="go('site-traffic')">看这个站点的流量 →</n-button>
        </n-descriptions-item>
      </n-descriptions>
    </n-card>
  </div>
</template>

<style scoped>
.stat-label { font-size: var(--fs-sm); color: var(--muted); }
.stat-value { font-size: var(--fs-2xl); font-weight: 650; line-height: 1.4; color: var(--ink); font-variant-numeric: tabular-nums; }
</style>