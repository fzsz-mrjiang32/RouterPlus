<script setup lang="ts">
/**
 * 建站向导壳：5 步状态机 + 串行创建 + 失败保留已完成项与幂等重试（PRD §5）。
 * 不做自动回滚：删除站点会级联删规则/页面，重试代价低于回滚。
 */
import { computed, ref, watch } from 'vue'
import { NButton, NModal, NSteps, NStep, useMessage } from 'naive-ui'
import { api, type SiteInput } from '../../api'
import StepType from '../wizard/StepType.vue'
import StepSource from '../wizard/StepSource.vue'
import StepHttps from '../wizard/StepHttps.vue'
import StepCheck from '../wizard/StepCheck.vue'
import StepDone from '../wizard/StepDone.vue'
import { createWizardState, type CreatedRef, type WizardState } from './wizard-state'
import { normalizeHostText } from './siteRules'
import { useSitesStore } from '../../stores/sites'
import { useUiStore } from '../../stores/ui'

const props = withDefaults(
  defineProps<{ show: boolean; initialKind?: 'proxy' | 'pages' | 'redirect' }>(),
  { initialKind: 'proxy' },
)
const emit = defineEmits<{ (e: 'update:show', v: boolean): void; (e: 'created'): void }>()
const message = useMessage()
const sitesStore = useSitesStore()
const ui = useUiStore()

const state = ref<WizardState>(createWizardState(props.initialKind))
const typeStep = ref<{ validate: () => Promise<boolean> } | null>(null)
const sourceStep = ref<{ validate: () => Promise<boolean> } | null>(null)
const httpsStep = ref<{ validate: () => Promise<boolean> } | null>(null)
const checkStep = ref<{ blocked?: boolean } | null>(null)

const stepNames = ['选择类型与域名', '内容来源', 'HTTPS', '检查', '完成']
const canBack = computed(() => state.value.step > 1 && state.value.step < 5)
const canNext = computed(() => state.value.step < 4 && state.value.step > 0)

watch(
  () => props.show,
  (open) => {
    if (open) state.value = createWizardState(props.initialKind)
  },
)

function close() {
  emit('update:show', false)
}

async function next() {
  if (state.value.step === 1 && !(await typeStep.value?.validate())) return
  if (state.value.step === 2 && !(await sourceStep.value?.validate())) return
  if (state.value.step === 3 && !(await httpsStep.value?.validate())) return
  if (state.value.step === 4 && checkStep.value?.blocked) {
    message.error('检查清单有不通过项，先改掉再创建')
    return
  }
  state.value.step = Math.min(5, state.value.step + 1)
  if (state.value.step === 5 && !state.value.created.length) await submit()
}

function siteInput(): SiteInput {
  const s = state.value
  return {
    name: s.name.trim(),
    serverNames: normalizeHostText(s.hostsText),
    enabled: true,
    upstreamScheme: s.kind === 'proxy' ? s.upstream.scheme : 'http',
    upstreamHost: s.kind === 'proxy' ? s.upstream.host.trim() : '',
    upstreamPort: s.kind === 'proxy' ? s.upstream.port : 80,
    upstreamPath: s.kind === 'proxy' ? s.upstream.path.trim() : '',
    cacheEnabled: false,
    cacheTtl: 60,
  }
}

interface Job {
  key: string
  label: string
  link?: { name: string; params?: Record<string, string> }
  run: () => Promise<void>
}

function buildJobs(): Job[] {
  const s = state.value
  const jobs: Job[] = []
  let siteId = 0

  if (s.kind === 'proxy' || s.kind === 'redirect' || s.page.alsoSite) {
    jobs.push({
      key: 'site',
      label: s.kind === 'redirect' ? '站点（不回源）' : '站点',
      run: async () => {
        const created = await api.createSite(siteInput())
        siteId = created.id
        jobs.find((j) => j.key === 'site')!.link = {
          name: 'site-overview',
          params: { id: String(siteId) },
        }
      },
    })
  }
  if (s.kind === 'redirect') {
    jobs.push({
      key: 'rule',
      label: '整站跳转规则',
      run: async () => {
        await api.createRule({
          siteId,
          name: `${s.name.trim()} 整站跳转`,
          enabled: true,
          priority: 100,
          matchMethod: '*',
          matchPath: '',
          action: 'redirect',
          target: s.redirect.target.trim(),
          status: s.redirect.status,
        })
      },
    })
  }
  if (s.kind === 'pages') {
    if (s.page.newDir.trim()) {
      jobs.push({
        key: 'dir',
        label: `目录 ${s.page.newDir.trim()}`,
        run: async () => {
          const full = s.page.dir ? `${s.page.dir}/${s.page.newDir.trim()}` : s.page.newDir.trim()
          await api.createDir(full)
          s.page.dir = full
        },
      })
    }
    if (s.page.file) {
      jobs.push({
        key: 'file',
        label: `上传 ${s.page.file.name}`,
        run: async () => api.uploadFile(s.page.dir, s.page.file as File),
      })
    }
    jobs.push({
      key: 'page',
      label: '页面绑定',
      run: async () => {
        // 重试前先查同名页面，避免重复创建
        const existing = (await api.listPages()).find(
          (p) => p.domain === normalizeHostText(s.hostsText)[0] && (p.siteId ?? null) === (siteId || null),
        )
        const created = existing ?? (await api.createPage({
          domain: normalizeHostText(s.hostsText)[0],
          dir: s.page.dir,
          spa: s.page.spa,
          enabled: true,
          siteId: siteId || null,
        }))
        jobs.find((j) => j.key === 'page')!.link = { name: 'pages' }
        void created
      },
    })
  }
  if (s.https.mode === 'self') {
    jobs.push({
      key: 'cert',
      label: `自签证书 ${s.https.domain.trim()}`,
      run: async () => {
        const existing = (await api.listCerts()).find((c) => c.domain === s.https.domain.trim())
        if (!existing) {
          await api.selfSigned({
            domain: s.https.domain.trim(),
            altNames: s.https.altNames.split(',').map((x) => x.trim()).filter(Boolean),
            days: Number(s.https.days) || 90,
          })
        }
        jobs.find((j) => j.key === 'cert')!.link = {
          name: 'site-certs',
          params: siteId ? { id: String(siteId) } : { id: '0' },
        }
      },
    })
  }
  if (s.https.mode === 'acme') {
    jobs.push({
      key: 'cert',
      label: `ACME HTTP-01 签发 ${s.https.domain.trim()}（无自动续期）`,
      run: async () => {
        await api.acmeIssue({
          domain: s.https.domain.trim(),
          email: s.https.email.trim(),
        })
        jobs.find((j) => j.key === 'cert')!.link = {
          name: 'site-certs',
          params: siteId ? { id: String(siteId) } : { id: '0' },
        }
      },
    })
  }
  return jobs
}

async function submit(fromKey?: string) {
  if (!ui.canWrite) return
  const jobs = buildJobs()
  const start = fromKey ? Math.max(0, jobs.findIndex((j) => j.key === fromKey)) : 0
  const done: CreatedRef[] = state.value.created.filter((c) => !c.error && jobs.findIndex((j) => j.key === c.key) < start)
  state.value.busy = true
  state.value.error = ''
  for (let i = start; i < jobs.length; i += 1) {
    const job = jobs[i]
    try {
      await job.run()
      done.push({ key: job.key, label: job.label, link: job.link })
    } catch (e) {
      const msg = e instanceof Error ? e.message : '请求失败'
      done.push({
        key: job.key,
        label: `${job.label}：${msg}`,
        error: msg,
        retry: () => submit(job.key),
      })
      state.value.created = done
      state.value.error = `已完成 ${i}/${jobs.length}，第 ${i + 1} 步失败：${msg}`
      state.value.step = 5
      return
    }
  }
  state.value.created = done
  state.value.step = 5
  message.success('创建完成')
  await sitesStore.refreshAll().catch(() => {})
  emit('created')
}

async function retry(key: string) {
  await submit(key)
}

</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    title="新建站点"
    class="form-modal wizard-modal"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <n-steps :current="state.step" :status="state.error ? 'error' : 'process'" size="small" class="wizard-steps">
      <n-step v-for="name in stepNames" :key="name" :title="name" />
    </n-steps>

    <div class="wizard-body">
      <StepType v-if="state.step === 1" ref="typeStep" :state="state" />
      <StepSource v-else-if="state.step === 2" ref="sourceStep" :state="state" />
      <StepHttps v-else-if="state.step === 3" ref="httpsStep" :state="state" />
      <StepCheck v-else-if="state.step === 4" ref="checkStep" :state="state" />
      <StepDone v-else :state="state" @retry="retry" />
    </div>

    <template #footer>
      <div class="wizard-foot">
        <n-button v-if="state.step === 5" @click="close">关闭</n-button>
        <template v-else>
          <n-button v-if="canBack" @click="state.step -= 1">上一步</n-button>
          <div class="grow" />
          <n-button @click="close">取消</n-button>
          <n-button v-if="canNext" type="primary" @click="next">下一步</n-button>
          <n-button v-else type="primary" :loading="state.busy" :disabled="!ui.canWrite" title="只读账号不能修改" @click="submit()">
            创建
          </n-button>
        </template>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.wizard-modal { width: min(720px, calc(100vw - var(--sp-4))); }
.wizard-steps { margin-bottom: var(--sp-4); }
.wizard-body { min-height: 220px; }
.wizard-foot { display: flex; align-items: center; gap: var(--sp-2); }
.grow { flex: 1; }
@media (max-width: 640px) {
  .wizard-steps :deep(.n-step) { padding-right: var(--sp-1); }
  .wizard-foot { flex-wrap: wrap; }
}
</style>
