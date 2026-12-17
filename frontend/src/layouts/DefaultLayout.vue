<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  NLayout, NLayoutSider, NLayoutHeader, NLayoutContent, NMenu, NIcon, NButton, NSpace, NText,
  NTag, NDrawer, NDrawerContent, NDropdown, NAlert,
} from 'naive-ui'
import {
  SpeedometerOutline, ServerOutline, OptionsOutline, ShieldCheckmarkOutline,
  BanOutline, PulseOutline, RibbonOutline, SettingsOutline, LogOutOutline,
  PeopleOutline, KeyOutline, PersonCircleOutline, ArrowBackOutline, MenuOutline,
} from '@vicons/ionicons5'
import { useAuthStore } from '../stores/auth'
import { useThemeStore } from '../stores/theme'
import { api, type Site } from '../api'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()

const icon = (comp: typeof SpeedometerOutline) => () => h(NIcon, null, { default: () => h(comp) })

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
const underAttack = ref('off')
const uaBanner = ref(false)

const globalMenu = [
  { label: '概览', key: 'dashboard', icon: icon(SpeedometerOutline) },
  { label: '站点', key: 'sites', icon: icon(ServerOutline) },
  { label: '封禁', key: 'bans', icon: icon(BanOutline) },
  { label: '流量', key: 'traffic', icon: icon(PulseOutline) },
  { label: '账号', key: 'users', icon: icon(PeopleOutline) },
  { label: 'API Key', key: 'api-keys', icon: icon(KeyOutline) },
]

const siteMenu = computed(() => [
  { label: '概览', key: 'site-overview', icon: icon(SpeedometerOutline) },
  { label: '规则', key: 'site-rules', icon: icon(OptionsOutline) },
  { label: 'WAF', key: 'site-waf', icon: icon(ShieldCheckmarkOutline) },
  { label: '证书', key: 'site-certs', icon: icon(RibbonOutline) },
  { label: '流量', key: 'site-traffic', icon: icon(PulseOutline) },
  ...(isGlobalScope.value ? [{ label: '设置', key: 'site-settings', icon: icon(SettingsOutline) }] : []),
])

const menuOptions = computed(() => (inSite.value ? siteMenu.value : globalMenu))
const activeKey = computed(() => String(route.name ?? 'dashboard'))
const title = computed(() => {
  if (inSite.value) return isGlobalScope.value ? '全局配置' : site.value?.name ?? `站点 #${siteId.value}`
  return String(route.meta.title ?? 'RouterPlus++')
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

function go(key: string) {
  if (inSite.value) router.push({ name: key, params: { id: String(siteId.value) } })
  else router.push({ name: key })
  mobileOpen.value = false
}

const mobileOpen = ref(false)
const isMobile = ref(false)
function syncMobile() {
  isMobile.value = window.innerWidth < 900
}
onMounted(() => {
  useThemeStore().loadRemote()
  api.getSettings().then((s) => {
    underAttack.value = String((s as any).underAttack ?? 'off')
    uaBanner.value = underAttack.value !== 'off'
  }).catch(() => {})
  syncMobile()
  window.addEventListener('resize', syncMobile)
  loadSite()
})
onUnmounted(() => window.removeEventListener('resize', syncMobile))
// 切站点 / 切作用域时重新拉站点信息
watch(siteId, loadSite)

const menu = () =>
  h(NMenu, {
    value: activeKey.value,
    options: menuOptions.value,
    onUpdateValue: (k: string) => go(k),
  })

const userOptions = [
  { label: '个人资料', key: 'profile' },
  { label: '退出登录', key: 'logout' },
]

async function onUser(key: string) {
  if (key === 'profile') return router.push({ name: 'profile' })
  await auth.logout()
  router.push('/login')
}
</script>

<template>
  <n-layout has-sider class="h-full">
    <n-layout-sider v-if="!isMobile" bordered :width="208" content-style="display:flex;flex-direction:column;">
      <div class="px-4 py-4 flex items-center gap-2">
        <div class="w-7 h-7 rounded text-white flex items-center justify-center font-bold"
             style="background: var(--rp-primary, #18a058)">R</div>
        <div class="font-semibold text-15px truncate">{{ inSite ? (isGlobalScope ? '全局' : site?.name ?? '站点') : 'RouterPlus++' }}</div>
      </div>

      <div v-if="inSite" class="px-3 pb-2">
        <n-button size="tiny" quaternary block @click="router.push('/sites')">
          <template #icon><n-icon :component="ArrowBackOutline" /></template>
          返回所有站点
        </n-button>
        <div v-if="!isGlobalScope" class="text-11px op-50 px-1 pt-2 truncate">
          {{ site?.serverNames?.join(', ') || '兜底站点' }}
        </div>
      </div>

      <n-menu :value="activeKey" :options="menuOptions" @update:value="go" />
    </n-layout-sider>

    <n-layout>
      <n-layout-header bordered class="px-4 h-14 flex items-center justify-between">
        <n-space align="center" :size="8">
          <n-button v-if="isMobile" quaternary size="small" @click="mobileOpen = true">
            <template #icon><n-icon :component="MenuOutline" /></template>
          </n-button>
          <n-button v-if="isMobile && inSite" quaternary size="small" @click="router.push('/sites')">
            <template #icon><n-icon :component="ArrowBackOutline" /></template>
          </n-button>
          <span class="font-medium truncate">{{ title }}</span>
          <n-tag v-if="inSite" size="small" :bordered="false" :type="isGlobalScope ? 'warning' : 'success'">
            {{ isGlobalScope ? '全局 · 所有站点继承' : '站点作用域' }}
          </n-tag>
        </n-space>
        <n-space align="center" :size="10">
          <n-dropdown :options="userOptions" @select="onUser" trigger="click">
            <n-button quaternary size="small">
              <template #icon><n-icon :component="PersonCircleOutline" /></template>
              <span class="max-w-120px truncate">{{ auth.username || 'admin' }}</span>
            </n-button>
          </n-dropdown>
          <n-text depth="3" class="text-12px">{{ auth.role === 'admin' ? '管理员' : '只读' }}</n-text>
        </n-space>
      </n-layout-header>

      <n-alert v-if="uaBanner" type="error" :bordered="false" closable class="m-2">
        Under Attack 模式已开启（{{ underAttack }}）——所有未被白名单放行的请求都会被挑战或限速。
      </n-alert>
      <n-layout-content class="bg-#f5f6f9 min-h-[calc(100vh-56px)]">
        <router-view />
      </n-layout-content>
    </n-layout>

    <n-drawer v-model:show="mobileOpen" :width="240" placement="left">
      <n-drawer-content closable body-content-style="padding:0;">
        <template #header>{{ inSite ? (isGlobalScope ? '全局' : site?.name ?? '站点') : 'RouterPlus++' }}</template>
        <div v-if="inSite" class="px-3 pb-2">
          <n-button size="tiny" quaternary block @click="router.push('/sites'); mobileOpen = false">
            返回所有站点
          </n-button>
        </div>
        <n-menu :value="activeKey" :options="menuOptions" @update:value="go" />
      </n-drawer-content>
    </n-drawer>
  </n-layout>
</template>