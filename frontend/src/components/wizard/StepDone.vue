<script setup lang="ts">
/** 第 5 步：已创建对象 + 重试入口 + 四个下一步出口 + 可复制的 curl -I。 */
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { NButton, NSpin, useMessage } from 'naive-ui'
import type { WizardState } from '../site/wizard-state'
import { normalizeHostText } from '../site/siteRules'

const props = defineProps<{ state: WizardState }>()
const emit = defineEmits<{ (e: 'retry', key: string): void }>()
const router = useRouter()
const message = useMessage()

const firstHost = computed(() => normalizeHostText(props.state.hostsText)[0] ?? '')
const siteRef = computed(() => props.state.created.find((c) => c.key === 'site'))
const scheme = computed(() => (props.state.https.mode !== 'skip' && props.state.tlsListen ? 'https' : 'http'))
const openUrl = computed(() => (firstHost.value ? `${scheme.value}://${firstHost.value}/` : ''))
const curl = computed(() => (firstHost.value ? `curl -I ${scheme.value}://${firstHost.value}/` : ''))

function go(name: string, id?: number) {
  if (id != null) router.push({ name, params: { id: String(id) } })
  else router.push({ name })
}

async function copyCurl() {
  try {
    await navigator.clipboard.writeText(curl.value)
    message.success('已复制')
  } catch {
    message.warning('复制失败，请手动选中命令')
  }
}
</script>

<template>
  <div class="stack">
    <div v-if="state.error" class="hint">{{ state.error }}</div>

    <div class="result-list">
      <div v-for="c in state.created" :key="c.key" class="result-row">
        <span>{{ c.label }}</span>
        <n-button v-if="c.link" size="tiny" quaternary type="primary" @click="go(c.link.name, c.link.params?.id ? Number(c.link.params.id) : undefined)">
          打开
        </n-button>
        <n-button v-if="c.retry" size="tiny" tertiary @click="emit('retry', c.key)">重试</n-button>
      </div>
    </div>

    <div v-if="state.kind === 'pages' && !siteRef" class="hint">
      这是一个独立页面，不占用站点位，规则只走全局规则。
    </div>
    <div v-else-if="state.https.mode === 'skip'" class="hint">
      还没有证书。HTTP 可以先访问；配好证书后 HTTPS 才会生效。
    </div>

    <div class="row ops">
      <n-button v-if="siteRef" size="small" type="primary" @click="go('site-overview', siteRef.link?.params?.id ? Number(siteRef.link.params.id) : undefined)">
        打开站点概览
      </n-button>
      <n-button size="small" @click="go(siteRef ? 'site-traffic' : 'traffic', siteRef?.link?.params?.id ? Number(siteRef.link.params.id) : undefined)">
        看流量
      </n-button>
      <n-button size="small" @click="go('site-certs', siteRef?.link?.params?.id ? Number(siteRef.link.params.id) : undefined)">
        看证书
      </n-button>
      <n-button v-if="openUrl" size="small" tag="a" :href="openUrl" target="_blank" rel="noopener noreferrer">
        试着访问
      </n-button>
    </div>

    <div v-if="curl" class="curl-box">
      <span class="mono">{{ curl }}</span>
      <n-button size="tiny" quaternary @click="copyCurl">复制</n-button>
    </div>
    <div class="hint">用 curl 从另一台机器验证；最近没有访问记录不等于站点不通，可能只是没人访问。</div>
    <n-spin v-if="state.busy" :show="state.busy" />
  </div>
</template>

<style scoped>
.result-list { display: flex; flex-direction: column; gap: var(--sp-1); }
.result-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--surface);
  font-size: var(--fs-sm);
}
.result-row > span { flex: 1; }
.ops { flex-wrap: wrap; }
.curl-box {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-ctl);
  background: var(--field);
}
.curl-box .mono { flex: 1; overflow-x: auto; }
</style>
