<script setup lang="ts">
/** 第 1 步：类型单选卡 + 名称 + Host（含冲突检测与预览清单）。 */
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { NButton, NForm, NFormItem, NInput, NTag, useMessage } from 'naive-ui'
import { Folder, Route as RouteIcon, Server } from '@lucide/vue'
import type { WizardKind, WizardState } from '../site/wizard-state'
import { normalizeHostText, SITE_NAME_MAX } from '../site/siteRules'
import { useSitesStore } from '../../stores/sites'

const props = defineProps<{ state: WizardState }>()
const router = useRouter()
const message = useMessage()
const sitesStore = useSitesStore()
const hostInput = ref<{ focus: () => void } | null>(null)

const kinds: { key: WizardKind; title: string; desc: string; icon: typeof Server }[] = [
  { key: 'proxy', title: '把请求转给我的应用', desc: '反向代理：Host → 上游地址', icon: Server },
  { key: 'pages', title: '用这台机器上的文件夹做网站', desc: '页面（Pages）：目录 + index.html，可独立存在', icon: Folder },
  { key: 'redirect', title: '所有请求都跳到另一个地址', desc: '整站跳转：需要一条跳转规则，这个站点不回源', icon: RouteIcon },
]

const hosts = computed(() => normalizeHostText(props.state.hostsText))
const conflicts = computed(() => sitesStore.conflictsOf(hosts.value))

watch(
  () => hosts.value,
  (list) => {
    if (!props.state.https.domain) props.state.https.domain = list[0] ?? ''
    if (!props.state.https.altNames) props.state.https.altNames = list.slice(1).join(', ')
  },
  { immediate: true },
)

const rules = {
  name: [
    { required: true, message: '站点名称不能为空', trigger: ['blur', 'input'] },
    { max: SITE_NAME_MAX, message: `站点名称不能超过 ${SITE_NAME_MAX} 个字符`, trigger: ['blur', 'input'] },
  ],
  hostsText: [
    {
      validator: () => {
        const list = normalizeHostText(props.state.hostsText)
        if (!list.length) return new Error('至少填一个 Host（逗号分隔，支持 *.example.com）')
        if (list.some((h) => h.includes('://') || h.includes('/') || /:\d+$/.test(h))) {
          return new Error('Host 只填主机名，不要带协议、端口或路径')
        }
        if (list.some((h) => h.includes('*') && !h.startsWith('*.'))) {
          return new Error('通配符只能写在最前面，如 *.example.com')
        }
        return true
      },
      trigger: ['blur', 'input'],
    },
  ],
}

function goConflict(kind: 'site' | 'page', id: number) {
  if (kind === 'site') {
    router.push({ name: 'site-overview', params: { id: String(id) } })
  } else {
    router.push({ name: 'pages' })
  }
}

async function validate(): Promise<boolean> {
  if (!props.state.name.trim()) {
    message.error('站点名称不能为空')
    return false
  }
  if (!hosts.value.length) {
    message.error('至少填一个 Host（逗号分隔）')
    return false
  }
  if (conflicts.value.length) {
    const c = conflicts.value[0]
    message.error(`${c.host} 已被${c.kind === 'site' ? '站点' : '页面'}「${c.name}」占用`)
    return false
  }
  return true
}

defineExpose({ validate })
</script>

<template>
  <div class="stack">
    <div class="kind-grid">
      <button
        v-for="k in kinds"
        :key="k.key"
        type="button"
        class="kind-card"
        :class="{ on: state.kind === k.key }"
        @click="state.kind = k.key"
      >
        <component :is="k.icon" :size="18" />
        <span class="kind-title">{{ k.title }}</span>
        <span class="hint">{{ k.desc }}</span>
      </button>
    </div>

    <n-form :model="state" :rules="rules" label-placement="top">
      <n-form-item label="名称" path="name">
        <n-input v-model:value="state.name" placeholder="例如 demo" />
      </n-form-item>
      <n-form-item label="Host（逗号分隔，支持 *.example.com）" path="hostsText">
        <n-input ref="hostInput" v-model:value="state.hostsText" placeholder="demo.example.com, *.example.com" />
      </n-form-item>
    </n-form>

    <div v-if="conflicts.length" class="conflict">
      <div class="conflict-title">Host 已被占用，直接创建会静默接管流量：</div>
      <div v-for="c in conflicts" :key="`${c.kind}-${c.id}-${c.host}`" class="hint">
        {{ c.host }} → {{ c.kind === 'site' ? '站点' : '页面' }}「{{ c.name }}」<n-tag size="tiny" :bordered="false" type="error">不通过</n-tag>
      </div>
      <div class="row">
        <n-button size="tiny" @click="hostInput?.focus()">改名继续</n-button>
        <n-button size="tiny" tertiary @click="goConflict(conflicts[0].kind, conflicts[0].id)">
          去看看那个{{ conflicts[0].kind === 'site' ? '站点' : '页面' }}
        </n-button>
      </div>
    </div>

    <div v-else-if="hosts.length" class="hint">将使用 Host：{{ hosts.join(' · ') }}</div>
    <div v-if="state.kind === 'pages'" class="hint">
      页面可以独立存在，不占用站点位，规则只走全局规则；也可以在第 2 步勾选同时登记为站点。
    </div>
  </div>
</template>

<style scoped>
.kind-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-2); }
.kind-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--sp-1);
  padding: var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--surface);
  color: var(--ink-2);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.kind-card.on { border-color: var(--brand); background: var(--brand-soft); color: var(--brand); }
.kind-title { font-size: var(--fs-md); font-weight: 600; color: var(--ink); }
.conflict {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  padding: var(--sp-3);
  border: 1px solid var(--bad);
  border-radius: var(--r-tile);
  background: var(--bad-soft);
}
.conflict-title { font-size: var(--fs-sm); font-weight: 600; color: var(--bad); }
@media (max-width: 640px) {
  .kind-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
