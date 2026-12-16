<script setup lang="ts">
import { computed, h } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  NLayout, NLayoutSider, NLayoutHeader, NLayoutContent, NMenu, NIcon, NButton, NSpace, NText, NTag,
} from 'naive-ui'
import {
  SpeedometerOutline, ServerOutline, OptionsOutline, ShieldCheckmarkOutline,
  BanOutline, PulseOutline, RibbonOutline, SettingsOutline, LogOutOutline,
  PeopleOutline, KeyOutline,
} from '@vicons/ionicons5'
import { useAuthStore } from '../stores/auth'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()

const icon = (comp: typeof SpeedometerOutline) => () => h(NIcon, null, { default: () => h(comp) })

const menuOptions = [
  { label: '概览', key: 'dashboard', icon: icon(SpeedometerOutline) },
  { label: '站点', key: 'sites', icon: icon(ServerOutline) },
  { label: '规则', key: 'rules', icon: icon(OptionsOutline) },
  { label: 'WAF', key: 'waf', icon: icon(ShieldCheckmarkOutline) },
  { label: '封禁', key: 'bans', icon: icon(BanOutline) },
  { label: '流量', key: 'traffic', icon: icon(PulseOutline) },
  { label: '证书', key: 'certs', icon: icon(RibbonOutline) },
  { label: '账号', key: 'users', icon: icon(PeopleOutline) },
  { label: 'API Key', key: 'api-keys', icon: icon(KeyOutline) },
  { label: '设置', key: 'settings', icon: icon(SettingsOutline) },
]

const activeKey = computed(() => String(route.name ?? 'dashboard'))
const title = computed(() => String(route.meta.title ?? 'RouterPlus++'))

async function onLogout() {
  await auth.logout()
  router.push('/login')
}
</script>

<template>
  <n-layout has-sider class="h-full">
    <n-layout-sider bordered :width="200" content-style="display:flex;flex-direction:column;">
      <div class="px-5 py-4 flex items-center gap-2">
        <div class="w-7 h-7 rounded bg-emerald-500 text-white flex items-center justify-center font-bold">R</div>
        <div class="font-semibold text-15px">RouterPlus++</div>
      </div>
      <n-menu :value="activeKey" :options="menuOptions" @update:value="(k: string) => router.push({ name: k })" />
    </n-layout-sider>
    <n-layout>
      <n-layout-header bordered class="px-5 h-14 flex items-center justify-between">
        <span class="font-medium">{{ title }}</span>
        <n-space align="center" :size="12">
          <n-tag size="small" :bordered="false" type="success">管理员</n-tag>
          <n-text depth="3" class="text-13px">{{ auth.username || 'admin' }}</n-text>
          <n-button quaternary size="small" @click="onLogout">
            <template #icon><n-icon :component="LogOutOutline" /></template>
            退出
          </n-button>
        </n-space>
      </n-layout-header>
      <n-layout-content class="bg-#f5f6f9 min-h-[calc(100vh-56px)]">
        <router-view />
      </n-layout-content>
    </n-layout>
  </n-layout>
</template>
