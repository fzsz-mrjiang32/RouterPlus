<script setup lang="ts">
/** 第 4 步：检查清单（通过 / 注意 / 不通过），全部通过才允许创建（PRD §5.2）。 */
import { computed, onMounted, ref } from 'vue'
import { NTag } from 'naive-ui'
import { api, type SiteInput } from '../../api'
import type { WizardState } from '../site/wizard-state'
import { normalizeHostText, upstreamProblem } from '../site/siteRules'
import { useSitesStore } from '../../stores/sites'

interface CheckItem { key: string; label: string; status: 'ok' | 'warn' | 'fail'; message: string }

const props = defineProps<{ state: WizardState }>()
const sitesStore = useSitesStore()
const dirFiles = ref<string[]>([])

onMounted(async () => {
  if (props.state.kind !== 'pages') return
  try {
    const all = (await api.listFiles(props.state.page.dir)) as Array<{ name: string; dir: boolean }>
    dirFiles.value = all.map((e) => e.name)
    props.state.hasIndexHtml = dirFiles.value.includes('index.html')
  } catch {
    dirFiles.value = []
    props.state.hasIndexHtml = false
  }
})

const items = computed<CheckItem[]>(() => {
  const out: CheckItem[] = []
  const hosts = normalizeHostText(props.state.hostsText)
  const conflicts = sitesStore.conflictsOf(hosts)
  out.push({
    key: 'host_unique',
    label: '域名未被占用',
    status: conflicts.length ? 'fail' : 'ok',
    message: conflicts.length
      ? `${conflicts[0].host} 已被${conflicts[0].kind === 'site' ? '站点' : '页面'}「${conflicts[0].name}」占用`
      : `${hosts.length} 个 Host 可用`,
  })

  if (props.state.kind === 'proxy') {
    const errs = upstreamProblem({
      name: props.state.name,
      serverNames: hosts,
      upstreamScheme: props.state.upstream.scheme,
      upstreamHost: props.state.upstream.host,
      upstreamPort: props.state.upstream.port,
      upstreamPath: props.state.upstream.path,
    } as SiteInput)
    const problem = errs.upstreamHost ?? errs.upstreamPort ?? errs.upstreamScheme ?? ''
    out.push({
      key: 'upstream_valid',
      label: '上游地址格式正确',
      status: problem ? 'fail' : 'ok',
      message: problem || `${props.state.upstream.scheme}://${props.state.upstream.host}:${props.state.upstream.port}`,
    })
  }
  if (props.state.kind === 'redirect') {
    const ok = /^https?:\/\/\S+$/i.test(props.state.redirect.target.trim())
    out.push({
      key: 'redirect_valid',
      label: '跳转地址格式正确',
      status: ok ? 'ok' : 'fail',
      message: ok ? `状态码 ${props.state.redirect.status}，不回源` : '跳转地址要以 http:// 或 https:// 开头',
    })
  }
  if (props.state.kind === 'pages') {
    const notReady = !props.state.hasIndexHtml
    out.push({
      key: 'page_ready',
      label: '目录存在且含 index.html',
      status: notReady ? 'warn' : 'ok',
      message: notReady ? '目录里没找到 index.html，保存后会标「未就绪」' : `目录 ${props.state.page.dir || '根目录'} 已有 index.html`,
    })
  }

  out.push({
    key: 'cert_present',
    label: '站点会有证书',
    status: props.state.https.mode === 'skip' ? 'warn' : 'ok',
    message: props.state.https.mode === 'self'
      ? `将生成自签证书 ${props.state.https.domain}`
      : props.state.https.mode === 'acme'
        ? `将发起 ACME HTTP-01 签发 ${props.state.https.domain}（无自动续期）`
        : '没有选证书，HTTP 可以先访问',
  })
  out.push({
    key: 'tls_listen',
    label: 'TLS 监听已开启',
    status: props.state.tlsListen ? 'ok' : 'warn',
    message: props.state.tlsListen ? `监听 ${props.state.tlsListen}` : 'rp.toml 的 tls_listen 为空，证书签了也用不上',
  })
  out.push({
    key: 'enabled',
    label: '站点默认启用',
    status: 'ok',
    message: '创建后启用；如需停用可在站点设置里改',
  })
  return out
})

const blocked = computed(() => items.value.some((i) => i.status === 'fail'))
</script>

<template>
  <div class="stack">
    <div class="hint">逐项检查配置是否自洽；「不通过」会阻断创建，「注意」可以继续。</div>
    <div v-for="item in items" :key="item.key" class="check-row">
      <span>{{ item.label }}</span>
      <span class="hint">{{ item.message }}</span>
      <n-tag size="tiny" :bordered="false" :type="item.status === 'ok' ? 'success' : item.status === 'warn' ? 'warning' : 'error'">
        {{ item.status === 'ok' ? '通过' : item.status === 'warn' ? '注意' : '不通过' }}
      </n-tag>
    </div>
    <div v-if="blocked" class="hint">有不通过项，先改掉再创建。</div>
  </div>
</template>

<style scoped>
.check-row {
  display: grid;
  grid-template-columns: 160px minmax(0, 1fr) 64px;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-tile);
  background: var(--surface);
  font-size: var(--fs-sm);
}
@media (max-width: 640px) {
  .check-row { grid-template-columns: minmax(0, 1fr) auto; }
  .check-row .hint { grid-column: 1 / -1; }
}
</style>
