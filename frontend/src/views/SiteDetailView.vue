<script setup lang="ts">
/** 站点概览：入口信息 + 资源计数 + 该站点的请求曲线。 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NCard, NSelect, NSpin, NTag, useMessage } from 'naive-ui'
import { ArrowRight, Award, Route as RouteIcon, ShieldCheck } from '@lucide/vue'
import { api, type Site } from '../api'
import TrafficChart from '../components/TrafficChart.vue'

interface Point { minute: number; requests: number; blocked: number; avgMs: number }
interface Series { buckets: Point[] }

const route = useRoute()
const router = useRouter()
const message = useMessage()
const siteId = computed(() => Number(route.params.id ?? 0))
const isGlobal = computed(() => siteId.value === 0)
const site = ref<Site | null>(null)
const counts = ref({ rules: 0, waf: 0, certs: 0 })
const range = ref(1440)
const series = ref<Series | null>(null)
const loading = ref(false)

const rangeOptions = [
  { label: '最近 1 小时', value: 60 },
  { label: '最近 6 小时', value: 360 },
  { label: '最近 24 小时', value: 1440 },
]

const buckets = computed(() => series.value?.buckets ?? [])
const title = computed(() => (isGlobal.value ? '全局配置' : site.value?.name ?? `站点 #${siteId.value}`))
const entry = computed(() => {
  if (!site.value || isGlobal.value) return ''
  const host = site.value.serverNames.length ? site.value.serverNames.join(' · ') : '兜底站点'
  return `${host} → ${site.value.upstreamScheme}://${site.value.upstreamHost}:${site.value.upstreamPort}${site.value.upstreamPath}`
})

async function load() {
  loading.value = true
  try {
    site.value = isGlobal.value ? null : await api.getSite(siteId.value)
    const scope = isGlobal.value ? null : siteId.value
    const [rules, waf, certs] = await Promise.all([api.listRules(), api.listWaf(), api.listCerts()])
    counts.value.rules = rules.filter((r) => (scope === null ? r.siteId == null : r.siteId === scope)).length
    counts.value.waf = waf.filter((w) => (scope === null ? w.siteId == null : w.siteId === scope)).length
    const names = new Set((site.value?.serverNames ?? []).map((n) => n.toLowerCase()))
    counts.value.certs = scope === null
      ? certs.length
      : certs.filter((c) => names.has(c.domain.toLowerCase())).length
    series.value = await api.statsSeries(range.value, isGlobal.value ? undefined : siteId.value)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function loadSeries() {
  try {
    series.value = await api.statsSeries(range.value, isGlobal.value ? undefined : siteId.value)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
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
        <h2 class="page-title">{{ title }}</h2>
        <div v-if="entry" class="page-sub mono">{{ entry }}</div>
      </div>
      <div class="row">
        <n-button tertiary @click="router.push({ name: 'sites' })">站点列表</n-button>
        <n-button v-if="isGlobal" type="primary" @click="go('site-settings')">全局设置</n-button>
      </div>
    </div>

    <n-spin :show="loading">
      <section class="tiles">
        <button type="button" class="tile" @click="go('site-rules')">
          <span class="tile-icon brand"><RouteIcon :size="17" :stroke-width="1.9" /></span>
          <span class="tile-label">规则</span>
          <span class="tile-value num">{{ counts.rules }}</span>
          <ArrowRight class="tile-go" :size="15" />
        </button>
        <button type="button" class="tile" @click="go('site-waf')">
          <span class="tile-icon ok"><ShieldCheck :size="17" :stroke-width="1.9" /></span>
          <span class="tile-label">WAF</span>
          <span class="tile-value num">{{ counts.waf }}</span>
          <ArrowRight class="tile-go" :size="15" />
        </button>
        <button type="button" class="tile" @click="go('site-certs')">
          <span class="tile-icon warn"><Award :size="17" :stroke-width="1.9" /></span>
          <span class="tile-label">证书</span>
          <span class="tile-value num">{{ counts.certs }}</span>
          <ArrowRight class="tile-go" :size="15" />
        </button>
      </section>

      <n-card :bordered="false" size="small" class="block">
        <div class="row">
          <span class="hint">流量入口</span>
          <n-tag v-if="site" size="small" :bordered="false" :type="site.enabled ? 'success' : 'default'">
            {{ site.enabled ? '启用' : '停用' }}
          </n-tag>
          <n-tag v-if="site" size="small" :bordered="false">
            缓存 {{ site.cacheEnabled ? `开 · ${site.cacheTtl}s` : '关' }}
          </n-tag>
          <n-button text type="primary" class="ml-auto" @click="go('site-traffic')">看流量 →</n-button>
        </div>
      </n-card>

      <div class="chart-row">
        <n-select v-model:value="range" :options="rangeOptions" size="small" class="w-140px" @update:value="loadSeries" />
      </div>
      <TrafficChart
        :points="buckets"
        metric="requests"
        :title="isGlobal ? '全部站点请求数 / 拦截数' : '这个站点的请求数 / 拦截数'"
      />
    </n-spin>
  </div>
</template>

<style scoped>
.tiles {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--sp-3);
}

.tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--sp-1);
  padding: var(--sp-4);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-card);
  background: var(--surface);
  box-shadow: var(--shadow-1);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--dur) var(--ease), box-shadow var(--dur) var(--ease);
}

.tile:hover {
  border-color: var(--line);
  box-shadow: var(--shadow-2);
}

.tile-icon {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: var(--r-ctl-sm);
  background: var(--field);
  color: var(--muted);
}

.tile-icon.brand { background: var(--brand-soft); color: var(--brand); }
.tile-icon.ok { background: var(--ok-soft); color: var(--ok); }
.tile-icon.warn { background: var(--warn-soft); color: var(--warn); }

.tile-label {
  margin-top: var(--sp-2);
  font-size: var(--fs-sm);
  color: var(--muted);
}

.tile-value {
  font-size: var(--fs-2xl);
  font-weight: 650;
  letter-spacing: -0.03em;
  color: var(--ink);
  line-height: 1.2;
}

.tile-go {
  position: absolute;
  top: var(--sp-4);
  right: var(--sp-4);
  color: var(--muted);
}

.block {
  margin-top: var(--sp-3);
}

.chart-row {
  display: flex;
  justify-content: flex-end;
  margin: var(--sp-3) 0 var(--sp-2);
}

.ml-auto { margin-left: auto; }

@media (max-width: 900px) {
  .tiles {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--sp-2);
  }
  .tile {
    padding: var(--sp-3);
  }
  .tile-value {
    font-size: var(--fs-xl);
  }
  .tile-go {
    display: none;
  }
}
</style>
