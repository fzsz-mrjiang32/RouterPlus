<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { NDropdown, useMessage } from 'naive-ui'
import { ChevronRight, MonitorSmartphone, Moon, Sun } from '@lucide/vue'
import { useAuthStore } from '../stores/auth'
import { useThemeStore } from '../stores/theme'

defineProps<{ inSite: boolean; scopeName: string; pageTitle: string }>()

const router = useRouter()
const auth = useAuthStore()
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

async function onUser(key: string) {
  if (key === 'profile') return router.push({ name: 'profile' })
  await auth.logout()
  message.success('已退出登录')
  router.push('/login')
}
</script>

<template>
  <header class="topbar">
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
      <button class="ghost" type="button" :title="`主题：${theme.themeLabel}`" @click="theme.cycle()">
        <component :is="themeIcon" :size="16" />
        <span class="ghost-label">{{ theme.themeLabel }}</span>
      </button>

      <n-dropdown :options="userOptions" trigger="click" placement="bottom-end" @select="onUser">
        <button class="user" type="button">
          <span class="avatar">{{ initial }}</span>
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

.crumb {
  display: flex;
  align-items: center;
  gap: var(--sp-1);
  min-width: 0;
  font-size: var(--fs-sm);
}

.crumb-root,
.crumb-sep {
  color: var(--muted);
}

.crumb-scope {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-2);
}

.crumb-current {
  font-weight: 600;
  color: var(--ink);
}

.top-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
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

.ghost:hover {
  color: var(--ink);
  background: var(--hover);
  border-color: var(--line-soft);
}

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

.user:hover {
  background: var(--hover);
  border-color: var(--line);
}

.avatar {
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

.user-text {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  line-height: 1.15;
  padding-right: var(--sp-1);
}

.user-name {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--ink);
}

.user-role {
  font-size: var(--fs-2xs);
  color: var(--muted);
}

@media (max-width: 900px) {
  .topbar {
    height: 52px;
    padding: 0 var(--sp-3);
  }
  /* 手机上顶栏只留当前页：站点上下文已经由底栏与页面内容表达 */
  .crumb-root,
  .crumb-scope,
  .crumb-sep {
    display: none;
  }
  .ghost-label,
  .user-text {
    display: none;
  }
  .ghost {
    padding: 0 var(--sp-2);
  }
  .user {
    padding: 3px;
    border-color: transparent;
    background: transparent;
  }
}
</style>