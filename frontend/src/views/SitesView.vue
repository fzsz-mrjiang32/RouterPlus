<script setup lang="ts">
/** 站点列表：卡片化 + 状态列 + Host 冲突告警 + 搜索筛选 + 建站向导（PRD §4 P0-2）。 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NInput, NSelect, NSpin, useMessage } from 'naive-ui'
import { Plus, Route as RouteIcon, Settings } from '@lucide/vue'
import { api, type Cert, type Page, type Rule, type Site } from '../api'
import ConfirmDanger from '../components/ConfirmDanger.vue'
import EmptyState from '../components/EmptyState.vue'
import HostChips from '../components/HostChips.vue'
import SiteStatusBadge from '../components/site/SiteStatusBadge.vue'
import SiteWizard from '../components/site/SiteWizard.vue'
import { useSitesStore } from '../stores/sites'
import { useUiStore } from '../stores/ui'
import { useLatest } from '../composables/useLatest'

const route = useRoute()
const router = useRouter()
const message = useMessage()
const sitesStore = useSitesStore()
const ui = useUiStore()
const latest = useLatest()

const rows = ref<Site[]>([])
const rules = ref<Rule[]>([])
const pages = ref<Page[]>([])
const certs = ref<Cert[]>([])
const requests24h = ref<Record<number, number>>({})
const tlsListen = ref(false)
const loading = ref(false)
const keyword = ref('')
const statusFilter = ref<'all' | 'enabled' | 'disabled' | 'unready'>('all')
const wizardOpen = ref(false)
const wizardKind = ref<'proxy' | 'pages' | 'redirect'>('proxy')
const deleteTarget = ref<Site | null>(null)

const statusOptions = [
  { label: '全部', value: 'all' },
  { label: '启用', value: 'enabled' },
  { label: '停用', value: 'disabled' },
  { label: '未就绪', value: 'unready' },
]

const showFilters = computed(() => rows.value.filter((s) => !s.system).length > 10)
const filtered = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return rows.value.filter((s) => {
    if (q && !s.name.toLowerCase().includes(q) && !(s.serverNames ?? []).some((h) => h.toLowerCase().includes(q))) {
      return false
    }
    if (statusFilter.value === 'enabled' && !s.enabled) return false
    if (statusFilter.value === 'disabled' && s.enabled) return false
    if (statusFilter.value === 'unready' && s.enabled && isReady(s)) return false
    return true
  })
})

const deleteImpacts = computed(() => {
  const site = deleteTarget.value
  if (!site) return []
  const ruleCount = rules.value.filter((r) => r.siteId === site.id).length
  const pageCount = pages.value.filter((p) => p.siteId === site.id).length
  return [
    `它的 ${ruleCount} 条规则、${pageCount} 个页面会一起删掉，证书保留。`,
    '删除后不能撤销。',
  ]
})

function isReady(site: Site): boolean {
  const bound = pages.value.filter((p) => p.siteId === site.id)
  return !bound.some((p) => p.ready === false) && !conflictOf(site)
}

function conflictOf(site: Site): string {
  const names = site.serverNames ?? []
  for (const host of names) {
    const h = host.trim().toLowerCase().replace(/\.$/, '')
    const s = rows.value.find(
      (other) => !other.system && other.id !== site.id &&
        (other.serverNames ?? []).some((n) => n.trim().toLowerCase().replace(/\.$/, '') === h),
    )
    if (s) return `Host ${host} 已被站点「${s.name}」占用`
    const p = pages.value.find((page) => page.domain.trim().toLowerCase() === h)
    if (p) return `Host ${host} 已被页面「${p.domain}」占用（页面优先，站点不再回源）`
  }
  return ''
}

function sourceOf(site: Site): string {
  if (site.system) return '内置服务（不代理）'
  if (!site.upstreamHost) return '不回源（跳转规则）'
  return `${site.upstreamScheme}://${site.upstreamHost}:${site.upstreamPort}${site.upstreamPath ?? ''}`
}

function hasCert(site: Site): boolean {
  const names = new Set((site.serverNames ?? []).map((n) => n.trim().toLowerCase().replace(/\.$/, '')))
  return certs.value.some((c) => names.has(c.domain.trim().toLowerCase()))
}

function ruleCount(id: number): number {
  return rules.value.filter((r) => r.siteId === id).length
}

function openWizard(kind: 'proxy' | 'pages' | 'redirect' = 'proxy') {
  wizardKind.value = kind
  wizardOpen.value = true
}

async function load() {
  const id = latest.nextId()
  loading.value = true
  try {
    const [allSites, allRules, allPages, allCerts, sys] = await Promise.all([
      api.listSites(),
      api.listRules(),
      api.listPages(),
      api.listCerts(),
      api.systemInfo(),
    ])
    if (!latest.isLatest(id)) return
    rows.value = allSites ?? []
    rules.value = allRules ?? []
    pages.value = allPages ?? []
    certs.value = allCerts ?? []
    tlsListen.value = !!sys.tlsListen
    sitesStore.sites = rows.value
    sitesStore.pages = pages.value
    sitesStore.certs = certs.value
    sitesStore.loaded = true
    // 24h 请求数按站点拉聚合；拉不到就显示「—」，不冒充 0
    const list = rows.value.filter((s) => !s.system).slice(0, 30)
    const results = await Promise.allSettled(list.map((s) => api.statsSeries(1440, s.id)))
    if (!latest.isLatest(id)) return
    const counts: Record<number, number> = {}
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value?.buckets) {
        counts[list[i].id] = r.value.buckets.reduce((acc, b) => acc + b.requests, 0)
      }
    })
    requests24h.value = counts
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

async function confirmDelete() {
  const target = deleteTarget.value
  if (!target) return
  await api.deleteSite(target.id)
  message.success('站点已删除')
  deleteTarget.value = null
  await load()
}

function onCreated() {
  wizardOpen.value = false
  load()
}

function applyQuery() {
  const q = route.query.create
  if (!q) return
  const kind = q === 'pages' ? 'pages' : 'proxy'
  openWizard(kind)
  router.replace({ name: 'sites' })
}

onMounted(() => {
  load()
  applyQuery()
})
watch(() => route.query.create, applyQuery)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">站点</h2>
        <div class="page-sub">一个站点就是一个域名：把它的请求交给上游，或交给这台机器上的文件</div>
      </div>
      <div class="row">
        <n-button tertiary :disabled="!ui.canWrite" title="只读账号不能修改" @click="router.push({ name: 'site-rules', params: { id: '0' } })">
          <template #icon><Settings :size="14" /></template>
          全局配置
        </n-button>
        <n-button type="primary" :disabled="!ui.canWrite" title="只读账号不能修改" @click="openWizard()">
          <template #icon><Plus :size="15" /></template>
          新建站点
        </n-button>
      </div>
    </div>

    <div v-if="showFilters" class="filters">
      <n-input v-model:value="keyword" size="small" clearable placeholder="按名称或 Host 搜索" class="search" />
      <n-select v-model:value="statusFilter" :options="statusOptions" size="small" class="filter-select" />
    </div>

    <n-spin :show="loading">
      <EmptyState
        v-if="!filtered.length && !loading"
        title="还没有站点"
        description="一个站点就是一个域名，把它的请求交给上游或这台机器上的文件。"
        :actions="[
          { label: '新建站点', primary: true, onClick: () => openWizard() },
          { label: '从静态页面开始', onClick: () => openWizard('pages') },
        ]"
      />

      <div v-else class="site-list">
        <article v-for="site in filtered" :key="site.id" class="site-card">
          <div class="site-main">
            <div class="site-title">
              <span class="site-name">{{ site.name }}</span>
              <span v-if="site.system" class="chip">系统</span>
              <SiteStatusBadge
                :enabled="site.enabled"
                :ready="isReady(site)"
                :has-cert="hasCert(site)"
                :tls-listen="tlsListen"
                :conflict-with="conflictOf(site)"
              />
            </div>
            <div class="site-meta">
              <span class="meta-k">Host</span>
              <HostChips :hosts="site.serverNames ?? []" :fallback="!site.system" />
            </div>
            <div class="site-meta">
              <span class="meta-k">来源</span>
              <span class="mono source">{{ sourceOf(site) }}</span>
            </div>
          </div>

          <div class="site-numbers">
            <div><span class="meta-k">HTTPS</span>
              <button
                type="button"
                class="link-btn"
                @click="router.push({ name: 'site-certs', params: { id: String(site.id) } })"
              >
                <span v-if="!tlsListen">TLS 未启用</span>
                <span v-else-if="hasCert(site)">有证书</span>
                <span v-else>无证书</span>
              </button>
            </div>
            <div><span class="meta-k">规则</span><span class="num">{{ ruleCount(site.id) }}</span></div>
            <div>
              <span class="meta-k">24h 请求</span>
              <span class="num">{{ requests24h[site.id] ?? '—' }}</span>
            </div>
          </div>

          <div class="site-ops">
            <template v-if="site.system">
              <span class="hint">只读 · 不可删除</span>
            </template>
            <template v-else>
              <n-button size="tiny" type="primary" secondary @click="router.push({ name: 'site-overview', params: { id: String(site.id) } })">
                打开站点
              </n-button>
              <n-button size="tiny" quaternary @click="router.push({ name: 'site-rules', params: { id: String(site.id) } })">
                <template #icon><RouteIcon :size="13" /></template>
                规则
              </n-button>
              <n-button size="tiny" quaternary @click="router.push({ name: 'site-settings', params: { id: String(site.id) } })">
                站点设置
              </n-button>
              <n-button
                v-if="ui.canWrite"
                size="tiny"
                quaternary
                type="error"
                @click="deleteTarget = site"
              >
                删除
              </n-button>
            </template>
          </div>
        </article>
      </div>
    </n-spin>

    <ConfirmDanger
      :show="!!deleteTarget"
      title="删除站点"
      :object-name="deleteTarget?.name ?? ''"
      :impacts="deleteImpacts"
      :require-name="deleteTarget?.name ?? ''"
      @update:show="(v: boolean) => !v && (deleteTarget = null)"
      :on-confirm="confirmDelete"
    />

    <SiteWizard
      v-model:show="wizardOpen"
      :initial-kind="wizardKind"
      @created="onCreated"
      @close="wizardOpen = false"
    />
  </div>
</template>

<style scoped>
.filters { display: flex; flex-wrap: wrap; gap: var(--sp-2); margin-bottom: var(--sp-3); }
.search { flex: 1 1 220px; min-width: 0; }
.filter-select { width: 140px; }
.site-list { display: flex; flex-direction: column; gap: var(--sp-2); }
.site-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 240px auto;
  align-items: center;
  gap: var(--sp-4);
  padding: var(--sp-4);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-card);
  background: var(--surface);
  box-shadow: var(--shadow-1);
}
.site-main { min-width: 0; display: flex; flex-direction: column; gap: var(--sp-1); }
.site-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-2); }
.site-name { font-size: var(--fs-lg); font-weight: 650; color: var(--ink); }
.site-meta { display: flex; align-items: center; gap: var(--sp-2); min-width: 0; }
.meta-k { flex: none; font-size: var(--fs-xs); color: var(--muted); }
.source { font-size: var(--fs-sm); color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.site-numbers { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-2); font-size: var(--fs-sm); }
.site-numbers > div { display: flex; flex-direction: column; gap: 2px; }
.link-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--brand);
  font: inherit;
  font-size: var(--fs-sm);
  text-align: left;
  cursor: pointer;
}
.site-ops { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--sp-1); }
.chip {
  padding: 1px var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--r-ctl-sm);
  font-size: var(--fs-2xs);
  color: var(--muted);
}
@media (max-width: 900px) {
  .site-card { grid-template-columns: minmax(0, 1fr); gap: var(--sp-3); padding: var(--sp-3); }
  .site-numbers { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .site-ops {
    justify-content: flex-start;
    padding-top: var(--sp-2);
    border-top: 1px solid var(--line-soft);
  }
  .site-ops :deep(.n-button) { min-height: 28px; }
}
</style>
