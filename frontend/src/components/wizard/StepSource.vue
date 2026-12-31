<script setup lang="ts">
/** 第 2 步：A 上游 / B 目录 + 上传 index.html / C 整站跳转目标与状态码。 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { NAlert, NForm, NFormItem, NInput, NInputNumber, NSelect, NSwitch, useMessage } from 'naive-ui'
import { api, type SiteInput } from '../../api'
import type { WizardState } from '../site/wizard-state'
import SiteFormFields from '../site/SiteFormFields.vue'
import { upstreamProblem } from '../site/siteRules'

interface DirEntry { name: string; path: string; dir: boolean }

const props = defineProps<{ state: WizardState }>()
const message = useMessage()
const dirs = ref<DirEntry[]>([])
const fields = ref<{ validate: () => Promise<boolean> } | null>(null)

/** SiteFormFields 需要 SiteInput 形状；与 state.upstream 双向同步，复用同一套校验 */
const upstreamModel = reactive<SiteInput>({
  name: props.state.name,
  serverNames: [],
  upstreamScheme: props.state.upstream.scheme,
  upstreamHost: props.state.upstream.host,
  upstreamPort: props.state.upstream.port,
  upstreamPath: props.state.upstream.path,
})
watch(
  () => ({ ...upstreamModel }),
  (m) => {
    props.state.upstream.scheme = (m.upstreamScheme as 'http' | 'https') || 'http'
    props.state.upstream.host = m.upstreamHost ?? ''
    props.state.upstream.port = Number(m.upstreamPort ?? 80)
    props.state.upstream.path = m.upstreamPath ?? ''
  },
  { deep: true },
)

onMounted(async () => {
  try {
    const all = (await api.listFiles()) as DirEntry[]
    dirs.value = all.filter((e) => e.dir)
  } catch {
    dirs.value = []
  }
})

const dirOptions = computed(() => [
  { label: 'data/files 根目录（会挂出所有文件）', value: '' },
  ...dirs.value.map((d) => ({ label: d.path, value: d.path })),
])

const rootWarning = computed(() => props.state.kind === 'pages' && props.state.page.dir === '')
const targetError = computed(() => {
  if (!props.state.redirect.target.trim()) return '跳转地址不能为空'
  if (!/^https?:\/\/\S+$/i.test(props.state.redirect.target.trim())) return '跳转地址要以 http:// 或 https:// 开头'
  return ''
})

watch(
  () => props.state.kind,
  (kind) => {
    if (kind === 'redirect' && !props.state.redirect.target) {
      props.state.redirect.target = 'https://'
    }
  },
)

function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  if (!file) return
  if (file.size > 10 * 1024 * 1024) {
    message.warning('单个文件不能超过 10 MiB')
    input.value = ''
    return
  }
  props.state.page.file = file
}

async function validate(): Promise<boolean> {
  if (props.state.kind === 'proxy') {
    const errs = upstreamProblem(upstreamModel)
    if (errs.upstreamHost || errs.upstreamPort || errs.upstreamScheme) {
      message.error(Object.values(errs)[0] ?? '上游地址不合法')
      return false
    }
    return (await fields.value?.validate()) ?? true
  }
  if (props.state.kind === 'redirect') {
    if (targetError.value) {
      message.error(targetError.value)
      return false
    }
    return true
  }
  // B 静态页面：目录必须已存在（根目录除外），文件不超过 10 MiB
  if (!rootWarning.value && props.state.page.dir && !dirs.value.some((d) => d.path === props.state.page.dir)) {
    message.error(`目录「${props.state.page.dir}」不存在：先建目录或选一个已有目录`)
    return false
  }
  return true
}

defineExpose({ validate })
</script>

<template>
  <div class="stack">
    <template v-if="state.kind === 'proxy'">
      <div class="hint">把匹配的 Host 请求转发到上游；只填主机名，端口 1..65535。</div>
      <SiteFormFields ref="fields" :model="upstreamModel" :names-text="state.hostsText" only-upstream />
    </template>

    <template v-else-if="state.kind === 'pages'">
      <n-form label-placement="top" :show-feedback="false">
        <n-form-item label="目录（相对 data/files）">
          <n-select v-model:value="state.page.dir" :options="dirOptions" placeholder="选择一个目录" />
        </n-form-item>
        <n-form-item label="或新建目录（会先调接口创建）">
          <n-input v-model:value="state.page.newDir" placeholder="例如 demo-site" />
        </n-form-item>
        <n-form-item label="上传 index.html（可选，≤ 10 MiB）">
          <input type="file" accept=".html,text/html" @change="onFile" />
          <div v-if="state.page.file" class="hint">已选 {{ state.page.file.name }}</div>
        </n-form-item>
        <n-form-item label="SPA 兜底（找不到文件时回落到 index.html）">
          <n-switch v-model:value="state.page.spa" />
        </n-form-item>
        <n-form-item label="同时登记为一个站点（可选，便于挂站点规则）">
          <n-switch v-model:value="state.page.alsoSite" />
        </n-form-item>
      </n-form>
      <n-alert v-if="rootWarning" type="warning" :bordered="false">
        留空会把 data/files 下所有文件挂出去，包括还没准备好的目录。建议先建一个专用目录。
      </n-alert>
    </template>

    <template v-else>
      <n-form label-placement="top" :show-feedback="false">
        <n-form-item label="目标地址（http:// 或 https:// 开头）">
          <n-input v-model:value="state.redirect.target" placeholder="https://new.example.com" />
        </n-form-item>
        <n-form-item label="状态码">
          <n-select
            v-model:value="state.redirect.status"
            :options="[
              { label: '302 临时跳转', value: 302 },
              { label: '301 永久跳转', value: 301 },
              { label: '307 保留方法跳转', value: 307 },
              { label: '308 永久保留方法跳转', value: 308 },
            ]"
          />
        </n-form-item>
      </n-form>
      <div class="hint">
        会创建一条跳转规则（matchPath 留空，匹配这个站点的全部路径）；站点上游不会被用到。
      </div>
    </template>
  </div>
</template>
