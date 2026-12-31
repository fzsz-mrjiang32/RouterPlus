<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { ShieldAlert } from '@lucide/vue'
import { useRoute, useRouter } from 'vue-router'
import AppDock from './AppDock.vue'
import AppSidebar from './AppSidebar.vue'
import AppTopbar from './AppTopbar.vue'
import { dockKeys, MORE_ITEM, moreExtras, useNavGroups } from './nav'
import { useSecurityStore } from '../stores/security'
import { useSitesStore } from '../stores/sites'
import { useThemeStore } from '../stores/theme'
import { useUiStore } from '../stores/ui'
import { api, type Site } from '../api'

const route = useRoute()
const router = useRouter()
const theme = useThemeStore()
const ui = useUiStore()
const security = useSecurityStore()
const sitesStore = useSitesStore()

const version = ref('')
const healthOk = ref(false)

/** 站点作用域（Cloudflare 式的「进入某个域名」）：路由里有 sites/:id 就算。 */
const siteId = computed(() => {
  const raw = route.params.id
  if (raw === undefined) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
})
const inSite = computed(() => siteId.value !== null)
const isGlobalScope = computed(() => siteId.value === 0)
const site = ref<Site | null>(null)
const sites = computed(() => sitesStore.userSites)

const groups = computed(() => useNavGroups(inSite.value, isGlobalScope.value))
const activeKey = computed(() => String(route.name ?? 'dashboard'))
const dockItems = computed(() => {
  const keys = dockKeys(inSite.value, isGlobalScope.value)
  const all = [...groups.value.flatMap((g) => g.items), MORE_ITEM]
  return keys.map((k) => all.find((i) => i.key === k)).filter((i): i is NonNullable<typeof i> => !!i)
})
const extras = computed(() => moreExtras(inSite.value, isGlobalScope.value))

const scopeName = computed(() =>
  isGlobalScope.value ? '全局配置' : site.value?.name ?? (siteId.value ? `站点 #${siteId.value}` : ''),
)
const scopeMeta = computed(() => {
  if (isGlobalScope.value) return ''
  const names = site.value?.serverNames ?? []
  return names.length ? names.join(' · ') : '兜底站点'
})
const pageTitle = computed(() => {
  if (inSite.value) {
    const item = groups.value.flatMap((g) => g.items).find((i) => i.key === activeKey.value)
    return item?.label ?? scopeName.value
  }
  return String(route.meta.title ?? '控制台')
})

async function loadSite() {
  sitesStore.refreshAll().catch(() => {
    /* 侧栏与顶栏是辅助信息，真正的数据加载由各视图负责 */
  })
  if (!siteId.value || isGlobalScope.value) {
    site.value = null
    return
  }
  try {
    site.value = await api.getSite(siteId.value)
  } catch {
    site.value = null
  }
}

async function loadRuntime() {
  try {
    const sys = await api.systemInfo()
    version.value = sys.version
  } catch {
    version.value = ''
  }
  try {
    const h = await api.probeHealth()
    healthOk.value = h.ok === true
  } catch {
    // 探不到就不显示运行态，绝不画静态绿点（§6 #30）
    healthOk.value = false
  }
}

function go(key: string) {
  if (key === 'profile') return router.push({ name: 'profile' })
  if (key === 'settings') return router.push({ name: 'settings' })
  if (key === 'global-config') return router.push({ name: 'site-rules', params: { id: '0' } })
  if (inSite.value) router.push({ name: key, params: { id: String(siteId.value) } })
  else router.push({ name: key })
}

const attackLabel = computed(() =>
  security.mode === 'challenge' ? '访客要先通过校验' : security.mode === 'ratelimit' ? '按 IP 限速' : '',
)

let securityTimer: number | undefined
let healthTimer: number | undefined

onMounted(() => {
  theme.loadRemote()
  security.load()
  securityTimer = window.setInterval(() => security.load(), 30_000)
  healthTimer = window.setInterval(() => {
    api.probeHealth().then((h) => (healthOk.value = h.ok === true)).catch(() => (healthOk.value = false))
  }, 15_000)
  loadRuntime()
  loadSite()
})
onUnmounted(() => {
  if (securityTimer) window.clearInterval(securityTimer)
  if (healthTimer) window.clearInterval(healthTimer)
})
watch(siteId, loadSite)
</script>

<template>
  <div class="shell">
    <AppSidebar
      class="side"
      :groups="groups"
      :active-key="activeKey"
      :in-site="inSite"
      :is-global-scope="isGlobalScope"
      :scope-name="scopeName"
      :scope-meta="scopeMeta"
      :version="version"
      :health-ok="healthOk"
      @select="go"
      @back="router.push({ name: 'sites' })"
    />

    <div class="main">
      <div v-if="security.mode !== 'off'" class="attack-banner">
        <ShieldAlert :size="14" :stroke-width="2" />
        <span>应急防护已开启 · {{ attackLabel }}</span>
        <button type="button" @click="router.push({ name: 'settings' })">调整</button>
      </div>
      <AppTopbar
        :in-site="inSite"
        :scope-name="scopeName"
        :page-title="pageTitle"
        :site-id="siteId"
        :sites="sites"
      />
      <main class="content">
        <router-view />
      </main>
    </div>

    <AppDock
      :items="dockItems"
      :groups="groups"
      :extras="extras"
      :active-key="activeKey"
      @select="go"
    />
  </div>
</template>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: var(--side-w) minmax(0, 1fr);
  min-height: 100vh;
}
.main { min-width: 0; display: flex; flex-direction: column; }
.content { flex: 1; min-width: 0; }

/* 全站横幅：状态一直在，提醒「现在处于防护中」 */
.attack-banner {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--page-pad-x);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: var(--fs-sm);
  border-bottom: 1px solid var(--line-soft);
}
.attack-banner button {
  margin-left: auto;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

@media (max-width: 900px) {
  .shell { grid-template-columns: minmax(0, 1fr); }
  .side { display: none; }
}
</style>
