<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { NDropdown, useMessage } from 'naive-ui'
import { ChevronDown, ChevronLeft, ChevronRight, MonitorSmartphone, Moon, Sun } from '@lucide/vue'
import type { Site } from '../api'
import { useAuthStore } from '../stores/auth'
import { useUiStore } from '../stores/ui'
import { useThemeStore } from '../stores/theme'

const props = defineProps<{
  inSite: boolean
  scopeName: string
  pageTitle: string
  siteId: number | null
  sites: Site[]
}>()

const router = useRouter()
const auth = useAuthStore()
const ui = useUiStore()
const theme = useThemeStore()
const message = useMessage()

const themeIcon = computed(() =>
  theme.mode === 'light' ? Sun : theme.mode === 'dark' ? Moon : MonitorSmartphone,
)
const initial = computed(() => (auth.username || 'A').slice(0, 1).toUpperCase())
const roleLabel = computed(() => (auth.role === 'admin' ? '管理员' : '只读'))

const userOptions = [
  { label: '个人资料', key: 'profile' },
  { label: '退出登录', key: 'logout' },
]

/** 手机端作用域切换：全局 + 所有站点 + 回站点列表，等价于桌面侧栏的「返回」 */
const scopeOptions = computed(() => [
  { label: '全局配置', key: '0' },
  ...props.sites.map((s) => ({ label: s.name, key: String(s.id) })),
  { type: 'divider', key: 'divider' },
  { label: '站点列表', key: 'sites' },
])

function onScope(key: string) {
  if (key === 'sites') return router.push({ name: 'sites' })
  router.push({ name: 'site-overview', params: { id: key } })
}

async function onUser(key: string) {
  if (key === 'profile') return router.push({ name: 'profile' })
  await auth.logout()
  message.success('已退出登录')
  router.push('/login')
}
</script>

<template>
  <header class="topbar" :class="{ 'in-scope': inSite }">
    <!-- 手机上侧栏整体收起：用「返回 + 作用域下拉」保证永远能回到一级目录 -->
    <div v-if="inSite" class="mobile-scope">
      <button class="icon-btn" type="button" aria-label="返回站点列表" @click="router.push({ name: 'sites' })">
        <ChevronLeft :size="18" />
      </button>
      <n-dropdown :options="scopeOptions" trigger="click" placement="bottom-start" @select="onScope">
        <button class="scope-btn" type="button">
          <span class="scope-name">{{ scopeName }}</span>
          <ChevronDown :size="14" />
        </button>
      </n-dropdown>
    </div>

    <div class="crumb">
      <span class="crumb-root">{{ inSite ? '站点' : '控制台' }}</span>
      <template v-if="inSite">
        <ChevronRight class="crumb-sep" :size="13" />
        <span class="crumb-scope">{{ scopeName }}</span>
      </template>
      <ChevronRight class="crumb-sep" :size="13" />
      <span class="crumb-current">{{ pageTitle }}</span>
    </div>

    <div class="top-actions">
      <span v-if="!ui.canWrite" class="readonly-tag" title="只读账号不能修改">只读</span>
      <button class="ghost" type="button" :title="`主题：${theme.themeLabel}`" @click="theme.cycle()">
        <component :is="themeIcon" :size="16" />
        <span class="ghost-label">{{ theme.themeLabel }}</span>
      </button>

      <n-dropdown :options="userOptions" trigger="click" placement="bottom-end" @select="onUser">
        <button class="user" type="button">
          <img v-if="auth.avatar" class="avatar" :src="auth.avatar" alt="头像" />
          <span v-else class="avatar">{{ initial }}</span>
          <span class="user-text">
            <span class="user-name">{{ auth.username || 'admin' }}</span>
            <span class="user-role">{{ roleLabel }}</span>
          </span>
        </button>
      </n-dropdown>
    </div>
  </header>
</template>

<style scoped>
.topbar {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-4);
  height: var(--top-h);
  padding: 0 var(--page-pad-x);
  border-bottom: 1px solid var(--line-soft);
  background: color-mix(in srgb, var(--surface) 86%, transparent);
  backdrop-filter: blur(10px);
}

.crumb { display: flex; align-items: center; gap: var(--sp-1); min-width: 0; font-size: var(--fs-sm); }
.mobile-scope { display: none; }
.crumb-root, .crumb-sep { color: var(--muted); }
.crumb-scope {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-2);
}
.crumb-current { font-weight: 600; color: var(--ink); }
.top-actions { display: flex; align-items: center; gap: var(--sp-2); }

.readonly-tag {
  padding: 2px var(--sp-2);
  border: 1px solid var(--line);
  border-radius: var(--r-pill);
  font-size: var(--fs-2xs);
  color: var(--muted);
}

.ghost {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  height: var(--ctl-h-sm);
  padding: 0 var(--sp-3);
  border: 1px solid transparent;
  border-radius: var(--r-ctl-sm);
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
  transition: color var(--dur) var(--ease), background var(--dur) var(--ease), border-color var(--dur) var(--ease);
}
.ghost:hover { color: var(--ink); background: var(--hover); border-color: var(--line-soft); }

.user {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: 3px var(--sp-2) 3px 3px;
  border: 1px solid var(--line-soft);
  border-radius: var(--r-pill);
  background: var(--surface);
  font: inherit;
  cursor: pointer;
  transition: border-color var(--dur) var(--ease), background var(--dur) var(--ease);
}
.user:hover { background: var(--hover); border-color: var(--line); }
.avatar {
  object-fit: cover;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: var(--r-pill);
  background: var(--brand-soft);
  color: var(--brand);
  font-size: var(--fs-sm);
  font-weight: 700;
}
.user-text { display: flex; flex-direction: column; align-items: flex-start; line-height: 1.15; padding-right: var(--sp-1); }
.user-name { font-size: var(--fs-sm); font-weight: 600; color: var(--ink); }
.user-role { font-size: var(--fs-2xs); color: var(--muted); }

@media (max-width: 900px) {
  .topbar { height: 52px; padding: 0 var(--sp-3); }
  .topbar.in-scope .crumb,
  .crumb-root, .crumb-scope, .crumb-sep { display: none; }
  .mobile-scope { display: flex; align-items: center; gap: var(--sp-1); min-width: 0; }
  .icon-btn {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border: 1px solid var(--line-soft);
    border-radius: var(--r-ctl-sm);
    background: var(--surface);
    color: var(--ink-2);
    cursor: pointer;
  }
  .scope-btn {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    min-width: 0;
    max-width: 180px;
    height: 30px;
    padding: 0 var(--sp-2);
    border: 0;
    border-radius: var(--r-ctl-sm);
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: var(--fs-md);
    font-weight: 600;
    cursor: pointer;
  }
  .scope-btn .scope-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ghost-label, .user-text { display: none; }
  .ghost { padding: 0 var(--sp-2); }
  .user { padding: 3px; border-color: transparent; background: transparent; }
}
</style>
