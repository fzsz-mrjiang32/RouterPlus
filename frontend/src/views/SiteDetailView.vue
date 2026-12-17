<script setup lang="ts">
/**
 * 站点工作台：规则 / WAF / 证书都在「站点」里配。
 * id = 0 是「全局」伪站点：这里的规则与 WAF 对所有站点生效（站点未单独配置时继承）。
 */
import { computed, h, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  NAlert, NButton, NCard, NDataTable, NForm, NFormItem, NInput, NInputNumber, NSelect,
  NSpace, NTabPane, NTabs, NTag, useDialog, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type Cert, type Rule, type Site, type WafRule } from '../api'
import { formatTime } from '../utils/format'

const route = useRoute()
const router = useRouter()
const message = useMessage()
const dialog = useDialog()

const siteId = computed(() => Number(route.params.id ?? 0))
const isGlobal = computed(() => siteId.value === 0)
const site = ref<Site | null>(null)
const rules = ref<Rule[]>([])
const wafs = ref<WafRule[]>([])
const certs = ref<Cert[]>([])
const loading = ref(false)

const ruleForm = reactive({ name: '', matchPath: '', action: 'block', target: '', status: 0, priority: 100 })
const wafForm = reactive({ name: '', kind: 'path', pattern: '' })

async function load() {
  loading.value = true
  try {
    const [allRules, allWaf, allCerts] = await Promise.all([
      api.listRules(),
      api.listWaf(),
      api.listCerts(),
    ])
    rules.value = allRules.filter((r) => (isGlobal.value ? r.siteId == null : r.siteId === siteId.value))
    wafs.value = allWaf.filter((w) => (isGlobal.value ? w.siteId == null : w.siteId === siteId.value))
    certs.value = allCerts
    site.value = isGlobal.value ? null : await api.getSite(siteId.value)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

const scope = computed(() => (isGlobal.value ? null : siteId.value))

async function addRule() {
  if (!ruleForm.name.trim()) return message.warning('给规则起个名字')
  try {
    await api.createRule({
      siteId: scope.value,
      name: ruleForm.name.trim(),
      enabled: true,
      priority: ruleForm.priority,
      matchMethod: '*',
      matchPath: ruleForm.matchPath.trim(),
      action: ruleForm.action,
      target: ruleForm.target,
      status: ruleForm.status,
    })
    message.success('已保存')
    ruleForm.name = ''
    ruleForm.matchPath = ''
    ruleForm.target = ''
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

async function addWaf() {
  if (!wafForm.name.trim() || !wafForm.pattern.trim()) return message.warning('名称和匹配内容都要填')
  try {
    await api.createWaf({
      name: wafForm.name.trim(),
      enabled: true,
      kind: wafForm.kind,
      pattern: wafForm.pattern.trim(),
      action: 'block',
      siteId: scope.value,
    })
    message.success('已保存')
    wafForm.name = ''
    wafForm.pattern = ''
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  }
}

function removeRule(row: Rule) {
  dialog.warning({
    title: '删除规则',
    content: `确认删除「${row.name}」？`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      await api.deleteRule(row.id)
      await load()
    },
  })
}

function removeWaf(row: WafRule) {
  dialog.warning({
    title: '删除 WAF 规则',
    content: `确认删除「${row.name}」？`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      await api.deleteWaf(row.id)
      await load()
    },
  })
}

const ruleColumns: DataTableColumns<Rule> = [
  { title: '优先级', key: 'priority', width: 80 },
  { title: '名称', key: 'name' },
  { title: '匹配', key: 'matchPath', render: (r) => `${r.matchMethod} ${r.matchPath || '*'}` },
  { title: '动作', key: 'action', width: 90, render: (r) => h(NTag, { size: 'small', bordered: false }, () => r.action) },
  { title: '目标', key: 'target', ellipsis: { tooltip: true } },
  {
    title: '',
    key: 'ops',
    width: 70,
    render: (r) => h(NButton, { size: 'tiny', quaternary: true, type: 'error', onClick: () => removeRule(r) }, () => '删除'),
  },
]

const wafColumns: DataTableColumns<WafRule> = [
  { title: '名称', key: 'name' },
  { title: '类型', key: 'kind', width: 90 },
  { title: '匹配内容', key: 'pattern', ellipsis: { tooltip: true } },
  { title: '动作', key: 'action', width: 90 },
  {
    title: '',
    key: 'ops',
    width: 70,
    render: (r) => h(NButton, { size: 'tiny', quaternary: true, type: 'error', onClick: () => removeWaf(r) }, () => '删除'),
  },
]

const certColumns: DataTableColumns<Cert> = [
  { title: '域名', key: 'domain' },
  { title: '备用名', key: 'altNames', render: (r) => (r.altNames?.length ? r.altNames.join(', ') : '—') },
  { title: '到期', key: 'expiresAt', render: (r) => (r.expiresAt ? formatTime(r.expiresAt) : '—') },
]

const relatedCerts = computed(() => {
  if (isGlobal.value || !site.value) return certs.value
  const names = new Set(site.value.serverNames.map((n) => n.toLowerCase()))
  return certs.value.filter((c) => names.has(c.domain.toLowerCase()))
})

const actionOptions = [
  { label: 'block（403 拦截）', value: 'block' },
  { label: 'redirect（跳转）', value: 'redirect' },
  { label: 'mock（直接回包）', value: 'mock' },
  { label: 'proxy（改写上游）', value: 'proxy' },
]
const kindOptions = [
  { label: 'ip（IP / CIDR）', value: 'ip' },
  { label: 'path（路径包含）', value: 'path' },
  { label: 'ua（UA 包含）', value: 'ua' },
  { label: 'query（查询串包含）', value: 'query' },
]

onMounted(load)
watch(() => route.params.id, load)
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <n-space align="center" :size="10">
          <n-button quaternary size="small" @click="router.push('/sites')">← 站点</n-button>
          <h2 class="page-title">{{ isGlobal ? '全局配置' : site?.name ?? `站点 #${siteId}` }}</h2>
          <n-tag v-if="isGlobal" size="small" :bordered="false" type="warning">全局 · 所有站点继承</n-tag>
        </n-space>
        <div class="page-subtitle">
          {{ isGlobal
            ? '这里配的规则与 WAF 对所有站点生效；站点自己配了同类规则时，站点优先'
            : '规则 / WAF / 证书都在站点里配；站点没配的规则回落到全局' }}
        </div>
      </div>
    </div>

    <n-alert v-if="!isGlobal && site" type="default" :bordered="false" class="mb-12px">
      上游：{{ site.upstreamScheme }}://{{ site.upstreamHost }}:{{ site.upstreamPort }}{{ site.upstreamPath }}
      · Host：{{ site.serverNames.length ? site.serverNames.join(', ') : '兜底站点' }}
      · 缓存：{{ site.cacheEnabled ? `开（TTL ${site.cacheTtl}s）` : '关' }}
    </n-alert>

    <n-tabs type="line" animated>
      <n-tab-pane name="rules" :tab="`规则 ${rules.length}`">
        <n-card :bordered="false" size="small" class="mb-12px">
          <n-form inline :show-feedback="false" label-placement="left">
            <n-form-item label="名称"><n-input v-model:value="ruleForm.name" style="width: 130px" /></n-form-item>
            <n-form-item label="路径前缀"><n-input v-model:value="ruleForm.matchPath" placeholder="/api" style="width: 130px" /></n-form-item>
            <n-form-item label="动作">
              <n-select v-model:value="ruleForm.action" :options="actionOptions" style="width: 190px" />
            </n-form-item>
            <n-form-item label="目标"><n-input v-model:value="ruleForm.target" placeholder="URL / 响应体" style="width: 170px" /></n-form-item>
            <n-form-item label="状态码"><n-input-number v-model:value="ruleForm.status" :min="0" :max="599" style="width: 100px" /></n-form-item>
            <n-form-item label="优先级"><n-input-number v-model:value="ruleForm.priority" :min="0" style="width: 100px" /></n-form-item>
            <n-button type="primary" @click="addRule">添加</n-button>
          </n-form>
        </n-card>
        <n-data-table :columns="ruleColumns" :data="rules" :loading="loading" :bordered="false" size="small" :pagination="false" />
      </n-tab-pane>

      <n-tab-pane name="waf" :tab="`WAF ${wafs.length}`">
        <n-card :bordered="false" size="small" class="mb-12px">
          <n-form inline :show-feedback="false" label-placement="left">
            <n-form-item label="名称"><n-input v-model:value="wafForm.name" style="width: 140px" /></n-form-item>
            <n-form-item label="类型"><n-select v-model:value="wafForm.kind" :options="kindOptions" style="width: 180px" /></n-form-item>
            <n-form-item label="匹配内容"><n-input v-model:value="wafForm.pattern" placeholder="/.env" style="width: 180px" /></n-form-item>
            <n-button type="primary" @click="addWaf">添加</n-button>
          </n-form>
        </n-card>
        <n-data-table :columns="wafColumns" :data="wafs" :loading="loading" :bordered="false" size="small" :pagination="false" />
      </n-tab-pane>

      <n-tab-pane name="certs" :tab="`证书 ${relatedCerts.length}`">
        <n-data-table :columns="certColumns" :data="relatedCerts" :loading="loading" :bordered="false" size="small" :pagination="false" />
        <div class="op-60 text-12px mt-8px">
          证书按域名匹配本站点的 serverNames；上传 / 自签在「证书」页统一管理。
        </div>
      </n-tab-pane>
    </n-tabs>
  </div>
</template>