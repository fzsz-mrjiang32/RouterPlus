<script setup lang="ts">
/** 站点概览：三直答（能否访问 / HTTPS / 最近 24h 请求）+ 缺证书卡 + 危险区。 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NSelect, NSpin, NTag, useMessage } from 'naive-ui'
import { ArrowRight, Award, Route as RouteIcon, Globe } from '@lucide/vue'
import { api, type Rule, type Site } from '../api'
import ConfirmDanger from '../components/ConfirmDanger.vue'
import Panel from '../components/Panel.vue'
import SiteStatusBadge from '../components/site/SiteStatusBadge.vue'
import TrafficChart from '../components/TrafficChart.vue'
import { certsForSite } from '../utils/certs'
import { useSitesStore } from '../stores/sites'
import { useUiStore } from '../stores/ui'
import { useLatest } from '../composables/useLatest'
import { formatTime } from '../utils/format'

interface Point { minute: number; requests: number; blocked: number; avgMs: number }
interface Series { buckets: Point[] }
interface ReadinessItem { key: string; status: string; message: string }
interface Readiness {
  items: ReadinessItem[]
  sample: { lastRequestAt?: number | null; requests24h: number; status5xx: number }
}

const route = useRoute()
const router = useRouter()
const message = useMessage()
const sitesStore = useSitesStore()
const ui = useUiStore()
const latest = useLatest()

const siteId = computed(() => Number(route.params.id ?? 0))
const isGlobal = computed(() => siteId.value === 0)
const site = ref<Site | null>(null)
const readiness = ref<Readiness | null>(null)
const rules = ref<Rule[]>([])
const range = ref(1440)
const series = ref<Series | null>(null)
const loading = ref(false)
const showDelete = ref(false)
const deleteImpact = ref({ rules: 0, pages: 0 })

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

const certInfo = computed(() => {
  if (!site.value) return { hasCert: false, matched: [] as string[], wildcard: false }
  const found = certsForSite(site.value, sitesStore.certs)
  return {
    hasCert: found.length > 0,
    matched: found.map((f) => f.cert.domain),
    wildcard: found.some((f) => f.wildcard),
  }
})

const accessAnswer = computed(() => {
  if (!site.value) return { label: '—', tone: 'default' as const }
  if (!site.value.enabled) return { label: '已停用', tone: 'default' as const }
  const fail = readiness.value?.items.find((i) => i.status === 'fail')
  if (fail) return { label: '未就绪', tone: 'warning' as const }
  return { label: '能访问', tone: 'success' as const }
})

const httpsAnswer = computed(() => {
  if (!sitesStore.userSites.length) return '—'
  const sys = tlsListen.value
  if (!sys) return 'TLS 未启用'
  return certInfo.value.hasCert
    ? `有证书${certInfo.value.wildcard ? '（通配匹配）' : ''}`
    : '无证书'
})
const tlsListen = ref('')

const trafficAnswer = computed(() => {
  const sample = readiness.value?.sample
  if (!sample) return '—'
  if (!sample.requests24h) return '最近 24 小时没有访问记录'
  const last = sample.lastRequestAt ? `，最近一次 ${formatTime(sample.lastRequestAt).slice(5, 16)}` : ''
  return `${sample.requests24h} 次请求${last}`
})

async function load() {
  if (!siteId.value) return
  const id = latest.nextId()
  loading.value = true
  try {
    const [, sys, allRules] = await Promise.all([
      sitesStore.refreshAll(),
      api.systemInfo(),
      api.listRules(),
    ])
    const [s, r] = await Promise.all([
      isGlobal.value ? Promise.resolve(null) : api.getSite(siteId.value),
      isGlobal.value ? Promise.resolve(null) : api.siteReadiness(siteId.value),
    ])
    if (!latest.isLatest(id)) return
    site.value = s
    readiness.value = r
    rules.value = allRules ?? []
    tlsListen.value = sys.tlsListen ?? ''
    deleteImpact.value = {
      rules: allRules.filter((rule) => rule.siteId === siteId.value).length,
      pages: sitesStore.pages.filter((p) => p.siteId === siteId.value).length,
    }
    await loadSeries()
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

async function loadSeries() {
  const id = latest.nextId()
  try {
    const s = await api.statsSeries(range.value, isGlobal.value ? undefined : siteId.value)
    if (latest.isLatest(id)) series.value = s
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  }
}

async function deleteSite() {
  await api.deleteSite(siteId.value)
  message.success('站点已删除')
  await sitesStore.refreshAll()
  router.push({ name: 'sites' })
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
        <n-button v-if="!isGlobal && ui.canWrite" @click="go('site-settings')">站点设置</n-button>
      </div>
    </div>

    <n-spin :show="loading">
      <template v-if="!isGlobal">
        <Panel title="这个站现在能访问吗" subtitle="只读检查：配置是否自洽 + 最近有没有请求">
          <div class="answers">
            <div class="answer">
              <span class="meta-k">能否访问</span>
              <n-tag size="small" :bordered="false" :type="accessAnswer.tone">{{ accessAnswer.label }}</n-tag>
            </div>
            <div class="answer">
              <span class="meta-k">HTTPS</span>
              <span class="answer-val">{{ httpsAnswer }}</span>
            </div>
            <div class="answer">
              <span class="meta-k">最近 24 小时</span>
              <span class="answer-val">{{ trafficAnswer }}</span>
            </div>
          </div>

          <div v-if="readiness?.items.length" class="readiness">
            <div v-for="item in readiness.items" :key="item.key" class="readiness-row">
              <n-tag size="tiny" :bordered="false" :type="item.status === 'ok' ? 'success' : item.status === 'warn' ? 'warning' : 'error'">
                {{ item.status === 'ok' ? '通过' : item.status === 'warn' ? '注意' : '不通过' }}
              </n-tag>
              <span class="hint">{{ item.message }}</span>
            </div>
          </div>

          <div v-if="site" class="row badges">
            <SiteStatusBadge
              :enabled="site.enabled"
              :ready="accessAnswer.label === '能访问'"
              :has-cert="certInfo.hasCert"
              :tls-listen="!!tlsListen"
            />
            <n-tag v-if="site" size="small" :bordered="false">缓存 {{ site.cacheEnabled ? `开 · ${site.cacheTtl}s` : '关' }}</n-tag>
          </div>
        </Panel>

        <Panel v-if="!certInfo.hasCert" title="这个站点还没有证书" class="mt-12px">
          <div class="row">
            <span class="hint">
              {{ tlsListen
                ? '签一张证书后才能走 HTTPS；自签证书在浏览器里会提示不受信任。'
                : '当前没有开启 TLS 监听，证书签了也用不上。需要在 rp.toml 配 tls_listen 并重启。' }}
            </span>
            <n-button size="small" type="primary" @click="router.push({ name: 'site-certs', params: { id: String(siteId) }, query: { new: '1' } })">
              生成自签证书
            </n-button>
          </div>
        </Panel>
      </template>

      <section class="tiles">
        <button type="button" class="tile" @click="go('site-rules')">
          <span class="tile-icon brand"><RouteIcon :size="17" :stroke-width="1.9" /></span>
          <span class="tile-label">规则</span>
          <span class="tile-value num">
            {{ rules.filter((r) => (isGlobal ? r.siteId == null : r.siteId === null || r.siteId === siteId)).length }}
          </span>
          <ArrowRight class="tile-go" :size="15" />
        </button>
        <button type="button" class="tile" @click="go('site-certs')">
          <span class="tile-icon warn"><Award :size="17" :stroke-width="1.9" /></span>
          <span class="tile-label">证书</span>
          <span class="tile-value num">{{ site ? certsForSite(site, sitesStore.certs).length : sitesStore.certs.length }}</span>
          <ArrowRight class="tile-go" :size="15" />
        </button>
        <button v-if="!isGlobal" type="button" class="tile" @click="go('site-pages')">
          <span class="tile-icon brand"><Globe :size="17" :stroke-width="1.9" /></span>
          <span class="tile-label">页面</span>
          <span class="tile-value num">{{ sitesStore.pages.filter((p) => p.siteId === siteId).length }}</span>
          <ArrowRight class="tile-go" :size="15" />
        </button>
      </section>

      <div class="chart-row">
        <n-select v-model:value="range" :options="rangeOptions" size="small" class="w-140px" @update:value="loadSeries" />
      </div>
      <TrafficChart
        :points="buckets"
        metric="requests"
        :title="isGlobal ? '全部站点请求数 / 拦截数' : '这个站点的请求数 / 拦截数'"
      />

      <Panel v-if="!isGlobal && ui.canWrite" title="危险区" class="mt-12px">
        <div class="row">
          <span class="hint">删除站点会连带删掉 {{ deleteImpact.rules }} 条规则、{{ deleteImpact.pages }} 个页面；证书保留。</span>
          <n-button type="error" secondary @click="showDelete = true">删除站点</n-button>
        </div>
      </Panel>
    </n-spin>

    <ConfirmDanger
      :show="showDelete"
      title="删除站点"
      :object-name="site?.name ?? ''"
      :impacts="[
        `它的 ${deleteImpact.rules} 条规则、${deleteImpact.pages} 个页面会一起删掉，证书保留。`,
        '删除后不能撤销。',
      ]"
      :require-name="site?.name ?? ''"
      :on-confirm="deleteSite"
      @update:show="(v: boolean) => (showDelete = v)"
    />
  </div>
</template>

<style scoped>
.mt-12px { margin-top: var(--sp-3); }
.answers { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-3); }
.answer { display: flex; flex-direction: column; gap: var(--sp-1); padding: var(--sp-3); border: 1px solid var(--line-soft); border-radius: var(--r-tile); background: var(--field); }
.meta-k { font-size: var(--fs-xs); color: var(--muted); }
.answer-val { font-size: var(--fs-md); font-weight: 600; color: var(--ink); }
.readiness { display: flex; flex-direction: column; gap: var(--sp-1); margin: var(--sp-3) 0; }
.readiness-row { display: flex; align-items: center; gap: var(--sp-2); }
.badges { margin-top: var(--sp-2); }
.tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-3); margin-top: var(--sp-3); }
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
}
.tile:hover { border-color: var(--line); box-shadow: var(--shadow-2); }
.tile-icon { display: grid; place-items: center; width: 30px; height: 30px; border-radius: var(--r-ctl-sm); background: var(--field); color: var(--muted); }
.tile-icon.brand { background: var(--brand-soft); color: var(--brand); }
.tile-icon.warn { background: var(--warn-soft); color: var(--warn); }
.tile-label { margin-top: var(--sp-2); font-size: var(--fs-sm); color: var(--muted); }
.tile-value { font-size: var(--fs-2xl); font-weight: 650; color: var(--ink); line-height: 1.2; }
.tile-go { position: absolute; top: var(--sp-4); right: var(--sp-4); color: var(--muted); }
.chart-row { display: flex; justify-content: flex-end; margin: var(--sp-3) 0 var(--sp-2); }
@media (max-width: 900px) {
  .answers, .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-2); }
  .tile { padding: var(--sp-3); }
  .tile-value { font-size: var(--fs-xl); }
  .tile-go { display: none; }
}
</style>
