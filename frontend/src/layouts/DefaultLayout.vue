<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppDock from './AppDock.vue'
import AppSidebar from './AppSidebar.vue'
import AppTopbar from './AppTopbar.vue'
import { dockKeys, GLOBAL_GROUPS, siteGroups } from './nav'
import { useThemeStore } from '../stores/theme'
import { api, type Site } from '../api'

const route = useRoute()
const router = useRouter()
const theme = useThemeStore()

const version = ref('')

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

const groups = computed(() => (inSite.value ? siteGroups(isGlobalScope.value) : GLOBAL_GROUPS))
const activeKey = computed(() => String(route.name ?? 'dashboard'))
const dockItems = computed(() => {
  const keys = dockKeys(inSite.value, isGlobalScope.value)
  return groups.value.flatMap((g) => g.items).filter((i) => keys.includes(i.key))
})

const scopeName = computed(() =>
  isGlobalScope.value ? '全局配置' : site.value?.name ?? (siteId.value ? `站点 #${siteId.value}` : ''),
)
const scopeMeta = computed(() => {
  if (isGlobalScope.value) return '所有站点继承'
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

async function loadVersion() {
  try {
    version.value = (await api.systemInfo()).version
  } catch {
    version.value = ''
  }
}

function go(key: string) {
  if (inSite.value) router.push({ name: key, params: { id: String(siteId.value) } })
  else router.push({ name: key })
}

onMounted(() => {
  theme.loadRemote()
  loadVersion()
  loadSite()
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
      @select="go"
      @back="router.push({ name: 'sites' })"
    />

    <div class="main">
      <AppTopbar :in-site="inSite" :scope-name="scopeName" :page-title="pageTitle" />
      <main class="content">
        <router-view />
      </main>
    </div>

    <AppDock :items="dockItems" :active-key="activeKey" @select="go" />
  </div>
</template>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: var(--side-w) minmax(0, 1fr);
  min-height: 100vh;
}

.main {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.content {
  flex: 1;
  min-width: 0;
}

@media (max-width: 900px) {
  .shell {
    grid-template-columns: minmax(0, 1fr);
  }
  .side {
    display: none;
  }
}
</style>