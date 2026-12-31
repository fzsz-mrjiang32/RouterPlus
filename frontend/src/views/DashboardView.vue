<script setup lang="ts">
/** 首屏四段：待办条 / 站点状态区 / 流量区 / 折叠的这台机器的负载（PRD §4 P0-1）。 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { NButton, NCollapse, NCollapseItem, NSelect, NSpin, useMessage } from 'naive-ui'
import { Cpu, Database, Layers, MemoryStick, ShieldX, Waypoints, Activity, Timer, Plus } from '@lucide/vue'
import { api, type Overview, type Site } from '../api'
import EmptyState from '../components/EmptyState.vue'
import Panel from '../components/Panel.vue'
import StatTile from '../components/StatTile.vue'
import SiteStatusBadge from '../components/site/SiteStatusBadge.vue'
import TrafficChart from '../components/TrafficChart.vue'
import { useSitesStore } from '../stores/sites'
import { useLatest } from '../composables/useLatest'
import { formatBytes } from '../utils/format'

interface Point { minute: number; requests: number; blocked: number; avgMs: number }

interface Series { minutes: number; buckets: Point[]; cpuPercent: number; memBytes: number; dbBusy: number }
interface ReadinessItem { key: string; status: string; message: string }

const router = useRouter()
const message = useMessage()
const sitesStore = useSitesStore()
const latest = useLatest()
const rangeMinutes = ref(1440)
const rangeOptions = [
  { label: '最近 1 小时', value: 60 },
  { label: '最近 6 小时', value: 360 },
  { label: '最近 24 小时', value: 1440 },
  { label: '最近 7 天', value: 10080 },
]
const ov = ref<Overview | null>(null)
const series = ref<Series | null>(null)
const tlsListen = ref('')
const readiness = ref<Record<number, ReadinessItem[]>>({})
const loading = ref(true)
const loadOpen = ref(false)
let timer: number | undefined

async function load() {
  const id = latest.nextId()
  try {
    const [o, s, sys] = await Promise.all([
      api.overview(rangeMinutes.value),
      api.statsSeries(rangeMinutes.value),
      api.systemInfo(),
    ])
    if (!latest.isLatest(id)) return
    ov.value = o
    series.value = s
    tlsListen.value = sys.tlsListen ?? ''
    await sitesStore.refreshAll()
    if (!latest.isLatest(id)) return
    // 待办与站点状态优先来自快照；readiness 用于把「配置不自洽」标成未就绪
    const list = sitesStore.userSites.slice(0, 20)
    const results = await Promise.allSettled(list.map((site) => api.siteReadiness(site.id)))
    if (!latest.isLatest(id)) return
    const next: Record<number, ReadinessItem[]> = {}
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value?.items) next[list[i].id] = r.value.items as ReadinessItem[]
    })
    readiness.value = next
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

const siteList = computed(() => sitesStore.userSites)
const buckets = computed(() => series.value?.buckets ?? [])
const rangeLabel = computed(() => rangeOptions.find((o) => o.value === rangeMinutes.value)?.label ?? '')

function siteReady(site: Site): boolean {
  const items = readiness.value[site.id]
  if (items?.some((i) => i.status === 'fail')) return false
  const bound = sitesStore.pages.filter((p) => p.siteId === site.id)
  return !bound.some((p) => p.ready === false)
}

function conflictLabel(site: Site): string {
  const c = sitesStore.conflictsOf(site.serverNames ?? [], site.id)
  return c.length ? `Host 被${c[0].kind === 'site' ? '站点' : '页面'}「${c[0].name}」占用` : ''
}

const todos = computed(() => {
  const out: { text: string; action: () => void }[] = []
  const unready = siteList.value.filter((s) => s.enabled && !siteReady(s)).length
  if (unready) {
    out.push({ text: `${unready} 个站点未就绪，检查上游、目录或 Host 冲突`, action: () => router.push({ name: 'sites' }) })
  }
  const noCert = siteList.value.filter((s) => !sitesStore.certStatusOf(s).hasCert).length
  if (noCert) {
    out.push({ text: `${noCert} 个站点缺证书`, action: () => router.push({ name: 'site-certs', params: { id: '0' } }) })
  }
  if (!tlsListen.value) {
    out.push({ text: 'TLS 监听未开启：rp.toml 的 tls_listen 为空，证书签了也用不上', action: () => router.push({ name: 'settings' }) })
  }
  return out
})

const trafficTiles = computed(() => {
  const points = buckets.value
  const avg = points.length ? Math.round(points.reduce((acc, p) => acc + p.avgMs, 0) / points.length) : 0
  return [
    { label: '请求数', value: String(ov.value?.requests ?? 0), icon: Waypoints, tone: 'ok' as const },
    { label: '拦截数', value: String(ov.value?.blocked ?? 0), icon: ShieldX, tone: 'bad' as const },
    { label: '5xx 数', value: String(ov.value?.errors ?? 0), icon: Activity, tone: 'warn' as const },
    { label: '平均耗时', value: String(avg), unit: 'ms', icon: Timer, tone: 'brand' as const },
  ]
})

const loadTiles = computed(() => [
  { label: 'CPU 使用率', value: series.value ? series.value.cpuPercent.toFixed(1) : '—', unit: '%', icon: Cpu, tone: 'brand' as const },
  { label: '内存占用', value: series.value ? formatBytes(series.value.memBytes) : '—', icon: MemoryStick, tone: 'brand' as const },
  {
    label: '数据库等待',
    value: series.value ? String(series.value.dbBusy) : '—',
    icon: Database,
    tone: 'warn' as const,
    hint: '连接池拿不到连接时会累加',
  },
  { label: '缓存条目', value: String(ov.value?.cacheEntries ?? 0), icon: Layers, tone: 'muted' as const },
])

function createSite(kind?: 'pages') {
  router.push(kind ? { name: 'sites', query: { create: kind } } : { name: 'sites', query: { create: '1' } })
}

onMounted(() => {
  load()
  timer = window.setInterval(load, 5000)
})
onUnmounted(() => timer && window.clearInterval(timer))
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">概览</h2>
        <div class="page-sub">{{ rangeLabel }}的请求与拦截，每 5 秒刷新</div>
      </div>
      <n-select
        v-if="siteList.length"
        v-model:value="rangeMinutes"
        :options="rangeOptions"
        size="small"
        class="range-select"
        @update:value="load"
      />
    </div>

    <n-spin :show="loading">
      <template v-if="!siteList.length">
        <EmptyState
          title="还没有站点"
          description="一个站点就是一个域名，把它的请求交给上游，或交给这台机器上的文件。"
          :actions="[
            { label: '新建站点', primary: true, onClick: () => createSite() },
            { label: '从静态页面开始', onClick: () => createSite('pages') },
          ]"
        />
      </template>

      <template v-else>
        <!-- ① 待办条 -->
        <div v-if="todos.length" class="todo-bar">
          <span class="todo-title">待办</span>
          <button v-for="todo in todos" :key="todo.text" type="button" @click="todo.action">
            {{ todo.text }}
          </button>
        </div>

        <!-- ② 站点状态区 -->
        <Panel title="站点状态" :subtitle="`${siteList.length} 个站点`" class="block">
          <template #extra>
            <n-button size="tiny" quaternary type="primary" @click="router.push({ name: 'sites' })">管理站点</n-button>
          </template>
          <div class="site-rows">
            <button
              v-for="site in siteList"
              :key="site.id"
              type="button"
              class="site-row"
              @click="router.push({ name: 'site-overview', params: { id: String(site.id) } })"
            >
              <span class="site-name">{{ site.name }}</span>
              <span class="site-hosts mono">{{ (site.serverNames ?? []).join(' · ') || '兜底站点' }}</span>
              <SiteStatusBadge
                :enabled="site.enabled"
                :ready="siteReady(site)"
                :has-cert="sitesStore.certStatusOf(site).hasCert"
                :tls-listen="!!tlsListen"
                :conflict-with="conflictLabel(site)"
              />
            </button>
          </div>
        </Panel>

        <!-- ③ 流量区 -->
        <Panel title="流量" :subtitle="`${rangeLabel}的请求与拦截`" class="block">
          <section class="kpis">
            <StatTile
              v-for="k in trafficTiles"
              :key="k.label"
              :label="k.label"
              :value="k.value"
              :unit="k.unit"
              :icon="k.icon"
              :tone="k.tone"
            />
          </section>
          <TrafficChart :points="buckets" metric="requests" title="请求数 / 拦截数" />
        </Panel>

        <!-- ④ 折叠的这台机器的负载：默认不渲染内容，展开才显示 -->
        <n-collapse
          :expanded-names="loadOpen ? ['load'] : []"
          @update:expanded-names="(v: string[]) => (loadOpen = v.includes('load'))"
          class="block"
        >
          <n-collapse-item title="这台机器的负载" name="load">
            <section v-if="loadOpen" class="kpis">
              <StatTile
                v-for="k in loadTiles"
                :key="k.label"
                :label="k.label"
                :value="k.value"
                :unit="k.unit"
                :icon="k.icon"
                :tone="k.tone"
                :hint="k.hint"
              />
            </section>
          </n-collapse-item>
        </n-collapse>
      </template>
    </n-spin>
  </div>
</template>

<style scoped>
.range-select { width: 132px; }
.block { margin-top: var(--sp-3); }
.todo-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-3) var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--r-card);
  background: var(--warn-soft);
  font-size: var(--fs-sm);
}
.todo-title { font-weight: 650; color: var(--warn); }
.todo-bar button {
  border: 0;
  background: transparent;
  color: var(--ink-2);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.site-rows { display: flex; flex-direction: column; gap: var(--sp-1); }
.site-row {
  display: grid;
  grid-template-columns: 150px minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--field);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.site-row:hover { border-color: var(--line); background: var(--hover); }
.site-name { font-size: var(--fs-md); font-weight: 600; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.site-hosts { font-size: var(--fs-sm); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: var(--sp-3); margin-bottom: var(--sp-3); }
@media (max-width: 900px) {
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-2); }
  .range-select { width: 128px; }
  .site-row { grid-template-columns: minmax(0, 1fr); gap: var(--sp-1); }
}
</style>
