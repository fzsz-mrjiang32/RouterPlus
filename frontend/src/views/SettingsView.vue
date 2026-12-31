<script setup lang="ts">
/**
 * 设置：5 组（外观 / 站点与数据 / 访问防护 / 评分与限速 / 关于），
 * 区块内保存 + 底部脏标记「保存改动」浮出条；改口令只在个人资料（PRD P1-4）。
 */
import { computed, onMounted, reactive, ref } from 'vue'
import {
  NAlert, NButton, NColorPicker, NDescriptions, NDescriptionsItem, NForm, NFormItem,
  NInput, NInputNumber, NRadioGroup, NRadioButton, NSelect, NSwitch, useMessage,
} from 'naive-ui'
import { api, type RuntimeSettings, type SystemInfo } from '../api'
import { consoleBase } from '../api/client'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import Panel from '../components/Panel.vue'
import { useSecurityStore, type AttackMode } from '../stores/security'
import { useThemeStore, type Radius, type ThemeMode } from '../stores/theme'
import { useUiStore } from '../stores/ui'

const message = useMessage()
const ui = useUiStore()
const theme = useThemeStore()
const security = useSecurityStore()
const confirmDanger = useConfirmDanger()

const info = ref<SystemInfo | null>(null)
const sampleRate = ref(0.05)
const consolePath = ref('/_console')
const saving = ref('')
const newConsolePath = ref('')
const attack = reactive({ mode: 'off' as AttackMode, rps: 5, whitelist: '' })
const runtime = reactive<RuntimeSettings>({
  captureMaxBytes: 0,
  cacheMaxEntries: 256,
  cacheMaxBodyBytes: 524288,
  banAllowLoopback: true,
  loginMaxAttempts: 5,
  loginWindowSecs: 300,
  loginLockSecs: 60,
  loginLockMaxSecs: 1800,
  botScoreEmpty: 60,
  botScoreScanner: 95,
  botScoreHeadless: 80,
  botScoreClient: 70,
  botScoreCrawler: 40,
  botScoreBrowser: 10,
  botScoreUnknown: 30,
})

const appearance = reactive({
  mode: theme.mode as ThemeMode,
  primary: theme.primary,
  radius: theme.radius as Radius,
  buttonSize: theme.buttonSize as 'tiny' | 'small' | 'medium' | 'large',
})
const primaryModel = computed({
  get: () => appearance.primary || getComputedStyle(document.documentElement).getPropertyValue('--brand').trim(),
  set: (v: string) => (appearance.primary = v),
})

const captureOff = computed(() => runtime.captureMaxBytes === 0)
const baseline = ref('')
function snapshot() {
  return JSON.stringify({
    appearance, sampleRate: sampleRate.value, consolePath: consolePath.value, runtime, attack,
  })
}
const dirty = computed(() => baseline.value !== '' && snapshot() !== baseline.value)

async function load() {
  try {
    const [settings, sys] = await Promise.all([api.getSettings(), api.systemInfo()])
    sampleRate.value = Number(settings.trafficSampleRate ?? 0.05)
    consolePath.value = String(settings.consolePath ?? '/_console')
    Object.assign(runtime, (settings.runtime ?? {}) as Partial<RuntimeSettings>)
    const runtimeRaw = (settings.runtime ?? {}) as Record<string, unknown>
    attack.mode = (runtimeRaw.underAttack as AttackMode) ?? 'off'
    attack.rps = Number(runtimeRaw.underAttackRps ?? 5)
    attack.whitelist = ((settings.attackWhitelist as string[] | undefined) ?? []).join('\n')
    Object.assign(appearance, {
      mode: theme.mode, primary: theme.primary, radius: theme.radius, buttonSize: theme.buttonSize,
    })
    info.value = sys
    baseline.value = snapshot()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
}

async function put(patch: Record<string, unknown>, key: string, tip: string): Promise<boolean> {
  if (!ui.canWrite) return false
  saving.value = key
  try {
    await api.putSettings(patch)
    message.success(tip)
    baseline.value = snapshot()
    return true
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
    return false
  } finally {
    saving.value = ''
  }
}

function runtimePatch(keys: (keyof RuntimeSettings)[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const k of keys) patch[k] = runtime[k]
  return patch
}

/** 外观：本地即时生效，保存同步到服务端 */
async function saveAppearance() {
  theme.mode = appearance.mode
  theme.primary = appearance.primary
  theme.radius = appearance.radius
  theme.buttonSize = appearance.buttonSize
  await put({ ui: { ...appearance } }, 'appearance', '外观已保存')
}

/** 控制台路径热生效：保存前二次确认，保存后给出新地址与跳转按钮 */
async function saveConsolePath() {
  const next = consolePath.value.trim()
  if (!next.startsWith('/')) {
    message.error('控制台路径要以 / 开头，例如 /_console')
    return
  }
  confirmDanger({
    title: '修改控制台路径',
    objectName: next,
    intro: '保存后本页地址立即失效，请用新路径重新打开。',
    positiveText: '确认修改',
    impacts: [
      `新的控制台地址是 ${consoleBase}${next}`,
      '记得更新书签；当前页面会在保存后失效，可用下方按钮跳转。',
    ],
    onConfirm: async () => {
      const ok = await put({ consolePath: next }, 'path', '控制台路径已保存')
      if (ok) newConsolePath.value = `${consoleBase}${next}${window.location.hash}`
    },
  })
}

async function saveSiteData() {
  await put(
    { trafficSampleRate: sampleRate.value, runtime: runtimePatch(['cacheMaxEntries', 'cacheMaxBodyBytes', 'captureMaxBytes']) },
    'site-data',
    captureOff.value ? '缓存已保存，证据采集已关闭' : '缓存与证据采集已生效',
  )
}

async function saveAccess() {
  const lines = attack.whitelist.split('\n').map((l) => l.trim()).filter(Boolean)
  const ok = await put(
    {
      runtime: { ...runtimePatch(['banAllowLoopback']), underAttack: attack.mode, underAttackRps: attack.rps },
      attackWhitelist: lines,
    },
    'access',
    attack.mode === 'off' ? '应急防护已关闭' : '访问防护已生效',
  )
  if (ok) security.set(attack.mode)
}

async function saveScoring() {
  await put(
    {
      runtime: runtimePatch([
        'loginMaxAttempts', 'loginWindowSecs', 'loginLockSecs', 'loginLockMaxSecs',
        'botScoreEmpty', 'botScoreScanner', 'botScoreHeadless', 'botScoreClient',
        'botScoreCrawler', 'botScoreBrowser', 'botScoreUnknown',
      ]),
    },
    'scoring',
    '评分与限速已生效',
  )
}

/** 底部「保存改动」：按脏标记提交整块快照，不漏任何字段 */
async function saveAll() {
  const lines = attack.whitelist.split('\n').map((l) => l.trim()).filter(Boolean)
  const ok = await put(
    {
      ui: { ...appearance },
      trafficSampleRate: sampleRate.value,
      consolePath: consolePath.value.trim(),
      attackWhitelist: lines,
      runtime: {
        ...runtime,
        underAttack: attack.mode,
        underAttackRps: attack.rps,
      },
    },
    'all',
    '改动已保存，下一次请求生效',
  )
  if (ok) {
    theme.mode = appearance.mode
    theme.primary = appearance.primary
    theme.radius = appearance.radius
    theme.buttonSize = appearance.buttonSize
    security.set(attack.mode)
  }
}

function jumpToNewPath() {
  if (newConsolePath.value) window.location.href = newConsolePath.value
}

onMounted(load)
</script>

<template>
  <div class="page" :class="{ 'has-dirty-bar': dirty }">
    <div class="page-head">
      <div>
        <h2 class="page-title">设置</h2>
        <div class="page-sub">每组保存立即生效；改口令在个人资料</div>
      </div>
    </div>

    <n-alert v-if="newConsolePath" type="success" :bordered="false" class="section">
      <div class="row">
        <span>控制台新地址：{{ newConsolePath }}</span>
        <n-button size="tiny" type="primary" @click="jumpToNewPath">跳转到新地址</n-button>
      </div>
    </n-alert>

    <!-- 1 外观 -->
    <Panel title="外观" subtitle="主题、主色、圆角与按钮尺寸；本机与服务端双写" class="section">
      <n-form label-placement="left" :show-feedback="false" :disabled="!ui.canWrite">
        <n-form-item label="主题">
          <n-radio-group v-model:value="appearance.mode" size="small">
            <n-radio-button value="light">浅色</n-radio-button>
            <n-radio-button value="dark">深色</n-radio-button>
            <n-radio-button value="auto">跟随系统</n-radio-button>
          </n-radio-group>
        </n-form-item>
        <n-form-item label="主色">
          <div class="row">
            <n-color-picker v-model:value="primaryModel" :show-alpha="false" class="w-140px" />
            <n-button text type="primary" @click="appearance.primary = ''">恢复默认</n-button>
          </div>
        </n-form-item>
        <n-form-item label="圆角">
          <n-select v-model:value="appearance.radius" class="w-140px" :options="[{ label: '小', value: 'small' }, { label: '中', value: 'medium' }, { label: '大', value: 'large' }]" />
        </n-form-item>
        <n-form-item label="按钮尺寸">
          <n-select v-model:value="appearance.buttonSize" class="w-140px" :options="[{ label: '紧凑', value: 'tiny' }, { label: '标准', value: 'small' }, { label: '宽大', value: 'medium' }]" />
        </n-form-item>
      </n-form>
      <template #footer>
        <n-button size="small" type="primary" :loading="saving === 'appearance'" :disabled="!ui.canWrite" title="只读账号不能修改" @click="saveAppearance">保存</n-button>
      </template>
    </Panel>

    <!-- 2 站点与数据 -->
    <Panel title="站点与数据" subtitle="控制台路径、流量采样、缓存与证据采集" class="section">
      <n-form label-placement="left" :show-feedback="false" :disabled="!ui.canWrite">
        <n-form-item label="控制台路径">
          <div class="row">
            <n-input v-model:value="consolePath" placeholder="/_console" />
            <n-button size="small" :loading="saving === 'path'" @click="saveConsolePath">保存</n-button>
          </div>
        </n-form-item>
        <n-form-item label="流量采样率">
          <n-input-number v-model:value="sampleRate" :min="0" :max="1" :step="0.01" class="grow" />
        </n-form-item>
        <n-form-item label="缓存条目上限">
          <n-input-number v-model:value="runtime.cacheMaxEntries" :min="1" :max="65536" :step="64" class="grow" />
        </n-form-item>
        <n-form-item label="缓存响应体上限">
          <n-input-number v-model:value="runtime.cacheMaxBodyBytes" :min="1" :max="16777216" :step="65536" class="grow">
            <template #suffix>字节</template>
          </n-input-number>
        </n-form-item>
        <n-form-item label="证据采集上限">
          <n-input-number v-model:value="runtime.captureMaxBytes" :min="0" :max="1048576" :step="512" class="grow">
            <template #suffix>{{ captureOff ? '关' : '字节' }}</template>
          </n-input-number>
        </n-form-item>
      </n-form>
      <template #footer>
        <n-button size="small" type="primary" :loading="saving === 'site-data'" :disabled="!ui.canWrite" title="只读账号不能修改" @click="saveSiteData">保存</n-button>
      </template>
    </Panel>

    <!-- 3 访问防护 -->
    <Panel title="访问防护" subtitle="应急防护（Under Attack）与封禁闸门" class="section">
      <n-form label-placement="left" :show-feedback="false" :disabled="!ui.canWrite">
        <n-form-item label="环回放行">
          <n-switch v-model:value="runtime.banAllowLoopback" />
        </n-form-item>
        <n-form-item label="应急防护">
          <n-select
            v-model:value="attack.mode"
            :options="[
              { label: '关闭', value: 'off' },
              { label: '挑战：503 + 校验页', value: 'challenge' },
              { label: '限速：按 IP 令牌桶', value: 'ratelimit' },
            ]"
          />
        </n-form-item>
        <n-form-item v-if="attack.mode === 'ratelimit'" label="限速 RPS">
          <n-input-number v-model:value="attack.rps" :min="1" :max="10000">
            <template #suffix>次/秒/IP</template>
          </n-input-number>
        </n-form-item>
        <n-form-item label="白名单">
          <n-input
            v-model:value="attack.whitelist"
            type="textarea"
            :autosize="{ minRows: 3, maxRows: 6 }"
            placeholder="每行一条：ip:10.0.0.0/8 或 path:/assets"
          />
        </n-form-item>
      </n-form>
      <div class="hint">只作用于站点流量；控制台与 API 不受影响。白名单优先于挑战与限速。</div>
      <template #footer>
        <n-button size="small" type="primary" :loading="saving === 'access'" :disabled="!ui.canWrite" title="只读账号不能修改" @click="saveAccess">保存</n-button>
      </template>
    </Panel>

    <!-- 4 评分与限速 -->
    <Panel title="评分与限速" subtitle="爬虫评分档位与登录失败限速" class="section">
      <n-form label-placement="left" :show-feedback="false" :disabled="!ui.canWrite">
        <div class="grid">
          <n-form-item label="失败上限"><n-input-number v-model:value="runtime.loginMaxAttempts" :min="1" :max="100" /></n-form-item>
          <n-form-item label="窗口秒数"><n-input-number v-model:value="runtime.loginWindowSecs" :min="5" :max="86400" /></n-form-item>
          <n-form-item label="锁定秒数"><n-input-number v-model:value="runtime.loginLockSecs" :min="1" :max="86400" /></n-form-item>
          <n-form-item label="锁定上限"><n-input-number v-model:value="runtime.loginLockMaxSecs" :min="1" :max="86400" /></n-form-item>
          <n-form-item label="空 UA"><n-input-number v-model:value="runtime.botScoreEmpty" :min="0" :max="100" /></n-form-item>
          <n-form-item label="扫描器"><n-input-number v-model:value="runtime.botScoreScanner" :min="0" :max="100" /></n-form-item>
          <n-form-item label="无头浏览器"><n-input-number v-model:value="runtime.botScoreHeadless" :min="0" :max="100" /></n-form-item>
          <n-form-item label="HTTP 客户端"><n-input-number v-model:value="runtime.botScoreClient" :min="0" :max="100" /></n-form-item>
          <n-form-item label="爬虫"><n-input-number v-model:value="runtime.botScoreCrawler" :min="0" :max="100" /></n-form-item>
          <n-form-item label="浏览器"><n-input-number v-model:value="runtime.botScoreBrowser" :min="0" :max="100" /></n-form-item>
          <n-form-item label="未识别"><n-input-number v-model:value="runtime.botScoreUnknown" :min="0" :max="100" /></n-form-item>
        </div>
      </n-form>
      <div class="hint">各类 UA 的评分档位（0–100）；规则条件「爬虫评分 ≥ 阈值」按此分判定，保存即生效。</div>
      <template #footer>
        <n-button size="small" type="primary" :loading="saving === 'scoring'" :disabled="!ui.canWrite" title="只读账号不能修改" @click="saveScoring">保存</n-button>
      </template>
    </Panel>

    <!-- 5 关于 -->
    <Panel title="关于" class="section">
      <n-descriptions :column="1" size="small" label-placement="left">
        <n-descriptions-item label="版本">{{ info?.version }}（{{ info?.versionCode }}）</n-descriptions-item>
        <n-descriptions-item label="监听">{{ info?.listen }} · TLS {{ info?.tlsListen || '关' }}</n-descriptions-item>
        <n-descriptions-item label="数据目录">{{ info?.dataDir }}</n-descriptions-item>
      </n-descriptions>
    </Panel>

    <div v-if="dirty && ui.canWrite" class="dirty-bar">
      <span>有未保存的改动</span>
      <n-button size="small" type="primary" :loading="saving === 'all'" @click="saveAll">保存改动</n-button>
    </div>
  </div>
</template>

<style scoped>
.section { margin-bottom: var(--sp-3); }
.row { display: flex; align-items: center; gap: var(--sp-2); width: 100%; min-width: 0; flex-wrap: wrap; }
.grow { flex: 1 1 auto; min-width: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0 var(--sp-4); width: 100%; }
.dirty-bar {
  position: fixed;
  left: 50%;
  bottom: var(--sp-4);
  transform: translateX(-50%);
  z-index: 30;
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-4);
  border: 1px solid var(--brand-line);
  border-radius: var(--r-pill);
  background: var(--surface);
  box-shadow: var(--shadow-2);
  font-size: var(--fs-sm);
}
.has-dirty-bar { padding-bottom: calc(var(--dock-h) + var(--sp-7)); }
@media (max-width: 900px) {
  .dirty-bar { bottom: calc(var(--dock-h) + var(--sp-2)); }
}
</style>
