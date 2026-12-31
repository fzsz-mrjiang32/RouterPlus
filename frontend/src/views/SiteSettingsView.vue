<script setup lang="ts">
/** 站点设置：Host / 上游 / 缓存 / 启停 + 危险区（唯一编辑入口，列表弹窗已下线）。 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NAlert, NButton, NSpin, useMessage } from 'naive-ui'
import { api, type Page, type Rule, type Site, type SiteInput } from '../api'
import ConfirmDanger from '../components/ConfirmDanger.vue'
import Panel from '../components/Panel.vue'
import SiteFormFields from '../components/site/SiteFormFields.vue'
import { normalizeHostText } from '../components/site/siteRules'
import { useSitesStore } from '../stores/sites'
import { useUiStore } from '../stores/ui'
import { useLatest } from '../composables/useLatest'

const route = useRoute()
const router = useRouter()
const message = useMessage()
const sitesStore = useSitesStore()
const ui = useUiStore()
const latest = useLatest()

const siteId = computed(() => Number(route.params.id ?? 0))
const site = ref<Site | null>(null)
const loading = ref(false)
const saving = ref(false)
const showDelete = ref(false)
const form = reactive<SiteInput>({
  name: '', enabled: true, listenPort: null, serverNames: [],
  upstreamScheme: 'http', upstreamHost: '', upstreamPort: 80, upstreamPath: '',
  cacheEnabled: false, cacheTtl: 60,
})
const namesText = ref('')
const fields = ref<{ validate: () => Promise<boolean> } | null>(null)
const conflictText = ref('')
const impact = ref({ rules: 0, pages: 0 })

const conflicts = computed(() => sitesStore.conflictsOf(form.serverNames ?? [], siteId.value))

async function load() {
  if (!siteId.value) return
  const id = latest.nextId()
  loading.value = true
  try {
    const [s, rules, pages] = await Promise.all([
      api.getSite(siteId.value),
      api.listRules(),
      api.listPages(),
      sitesStore.refreshAll(),
    ])
    if (!latest.isLatest(id)) return
    site.value = s
    Object.assign(form, {
      name: s.name,
      enabled: s.enabled,
      listenPort: s.listenPort,
      serverNames: [...(s.serverNames ?? [])],
      upstreamScheme: s.upstreamScheme,
      upstreamHost: s.upstreamHost,
      upstreamPort: s.upstreamPort,
      upstreamPath: s.upstreamPath,
      cacheEnabled: s.cacheEnabled,
      cacheTtl: s.cacheTtl,
    })
    namesText.value = (s.serverNames ?? []).join(', ')
    impact.value = {
      rules: rules.filter((r) => r.siteId === s.id).length,
      pages: pages.filter((p) => p.siteId === s.id).length,
    }
    conflictText.value = ''
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

async function save() {
  if (!ui.canWrite) return
  conflictText.value = ''
  const ok = await fields.value?.validate()
  if (!ok) return
  const list = normalizeHostText(namesText.value)
  form.serverNames = list
  const c = sitesStore.conflictsOf(list, siteId.value)
  if (c.length) {
    conflictText.value = `${c[0].host} 已被${c[0].kind === 'site' ? '站点' : '页面'}「${c[0].name}」占用，换一个 Host 再保存`
    return
  }
  saving.value = true
  try {
    await api.updateSite(siteId.value, { ...form })
    message.success('已保存，下一次请求生效')
    await sitesStore.refreshAll()
    // 让侧栏作用域副标题当场刷新（PRD P0-4 验收第 2 条）
    site.value = await api.getSite(siteId.value)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}

async function deleteSite() {
  await api.deleteSite(siteId.value)
  message.success('站点已删除')
  await sitesStore.refreshAll()
  router.push({ name: 'sites' })
}

onMounted(load)
watch(siteId, load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">站点设置</h2>
        <div class="page-sub">{{ site?.name ?? `站点 #${siteId}` }} · Host、上游、缓存与启停</div>
      </div>
      <n-button tertiary @click="router.push({ name: 'site-overview', params: { id: String(siteId) } })">
        返回站点概览
      </n-button>
    </div>

    <n-spin :show="loading">
      <Panel title="入口与上游" subtitle="修改后下一次请求生效">
        <n-alert v-if="conflictText" type="error" :bordered="false" class="mb-12px">{{ conflictText }}</n-alert>
        <SiteFormFields
          ref="fields"
          :model="form"
          :names-text="namesText"
          :disabled="!ui.canWrite"
          @update:names-text="(v: string) => (namesText = v)"
        />
        <template #footer>
          <n-button
            type="primary"
            :loading="saving"
            :disabled="!ui.canWrite"
            title="只读账号不能修改"
            @click="save"
          >
            保存
          </n-button>
        </template>
      </Panel>

      <Panel v-if="ui.canWrite" title="危险区" subtitle="删除站点会把它的规则和页面一起删掉" class="mt-12px">
        <div class="row">
          <span class="hint">删除「{{ site?.name }}」：{{ impact.rules }} 条规则、{{ impact.pages }} 个页面会一起删掉，证书保留。</span>
          <n-button type="error" secondary @click="showDelete = true">删除站点</n-button>
        </div>
      </Panel>
    </n-spin>

    <ConfirmDanger
      :show="showDelete"
      title="删除站点"
      :object-name="site?.name ?? ''"
      :impacts="[
        `它的 ${impact.rules} 条规则、${impact.pages} 个页面会一起删掉，证书保留。`,
        '删除后不能撤销。',
      ]"
      :require-name="site?.name ?? ''"
      :on-confirm="deleteSite"
      @update:show="(v: boolean) => (showDelete = v)"
    />
  </div>
</template>
