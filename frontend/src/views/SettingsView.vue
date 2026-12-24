<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import {
  NButton,
  NCard,
  NDescriptions,
  NDescriptionsItem,
  NForm,
  NFormItem,
  NGrid,
  NGridItem,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
  useMessage,
} from 'naive-ui'
import { api, type RuntimeSettings, type SystemInfo } from '../api'
import { useSecurityStore, type AttackMode } from '../stores/security'

const message = useMessage()
const info = ref<SystemInfo | null>(null)
const sampleRate = ref(0.05)
const consolePath = ref('/_console')
const saving = ref('')
const pwd = reactive({ current: '', next: '', confirm: '' })
const security = useSecurityStore()
/** Under Attack：模式与 RPS 走 runtime，白名单整组提交 */
const attack = reactive({ mode: 'off' as AttackMode, rps: 5, whitelist: '' })

/** 运行期参数：保存后立即生效，重启后从库里读回 */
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

const captureOff = computed(() => runtime.captureMaxBytes === 0)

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
    info.value = sys
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
}

async function save(patch: Record<string, unknown>, tip: string, key: string) {
  saving.value = key
  try {
    await api.putSettings(patch)
    message.success(tip)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = ''
  }
}

/** 只提交这一组字段，避免把没碰过的开关一起写回去 */
function saveRuntime(keys: (keyof RuntimeSettings)[], tip: string, key: string) {
  const patch: Record<string, unknown> = {}
  for (const k of keys) patch[k] = runtime[k]
  return save({ runtime: patch }, tip, key)
}

async function saveAttack() {
  const lines = attack.whitelist
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  await save(
    {
      runtime: { underAttack: attack.mode, underAttackRps: attack.rps },
      attackWhitelist: lines,
    },
    attack.mode === 'off' ? 'Under Attack 已关闭' : 'Under Attack 设置已生效',
    'attack',
  )
  security.set(attack.mode)
}

async function changePwd() {
  if (pwd.next.length < 8) return message.warning('新口令至少 8 位')
  if (pwd.next !== pwd.confirm) return message.warning('两次输入不一致')
  try {
    await api.changePassword({ currentPassword: pwd.current, newPassword: pwd.next })
    message.success('口令已更新')
    pwd.current = pwd.next = pwd.confirm = ''
  } catch (e) {
    message.error(e instanceof Error ? e.message : '修改失败')
  }
}

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">设置</h2>
      </div>
    </div>

    <n-card :bordered="false" size="small" title="常规" class="section">
      <n-form label-placement="left" label-width="104" :show-feedback="false">
        <n-form-item label="控制台路径">
          <div class="row">
            <n-input v-model:value="consolePath" placeholder="/_console" class="grow" />
            <n-button
              size="small"
              :loading="saving === 'general'"
              @click="save({ consolePath }, '控制台路径已保存', 'general')"
            >保存</n-button>
          </div>
        </n-form-item>
        <n-form-item label="缓存条目">
          <n-input-number v-model:value="runtime.cacheMaxEntries" :min="1" :max="65536" :step="64" class="grow" />
        </n-form-item>
        <n-form-item label="响应体上限">
          <n-input-number v-model:value="runtime.cacheMaxBodyBytes" :min="1" :max="16777216" :step="65536" class="grow">
            <template #suffix>字节</template>
          </n-input-number>
        </n-form-item>
        <n-form-item label=" ">
          <n-button
            size="small"
            type="primary"
            :loading="saving === 'cache'"
            @click="saveRuntime(['cacheMaxEntries', 'cacheMaxBodyBytes'], '缓存设置已生效', 'cache')"
          >保存缓存设置</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="观测" class="section">
      <n-form label-placement="left" label-width="104" :show-feedback="false">
        <n-form-item label="流量采样率">
          <div class="row">
            <n-input-number v-model:value="sampleRate" :min="0" :max="1" :step="0.01" class="grow" />
            <n-button
              size="small"
              :loading="saving === 'sample'"
              @click="save({ trafficSampleRate: sampleRate }, '采样率已保存', 'sample')"
            >保存</n-button>
          </div>
        </n-form-item>
        <n-form-item label="证据采集">
          <div class="row">
            <n-input-number
              v-model:value="runtime.captureMaxBytes"
              :min="0"
              :max="1048576"
              :step="512"
              class="grow"
              :disabled="false"
            >
              <template #suffix>{{ captureOff ? '关' : '字节' }}</template>
            </n-input-number>
            <n-button
              size="small"
              :loading="saving === 'capture'"
              @click="saveRuntime(['captureMaxBytes'], captureOff ? '证据采集已关闭' : '采集上限已生效', 'capture')"
            >保存</n-button>
          </div>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="安全" class="section">
      <n-form label-placement="left" label-width="104" :show-feedback="false">
        <n-form-item label="环回放行">
          <div class="row">
            <n-switch v-model:value="runtime.banAllowLoopback" class="grow" />
            <n-button
              size="small"
              :loading="saving === 'loopback'"
              @click="saveRuntime(['banAllowLoopback'], '封禁闸门已更新', 'loopback')"
            >保存</n-button>
          </div>
        </n-form-item>
        <n-grid :cols="1" :x-gap="12" responsive="screen" item-responsive>
          <n-grid-item span="1 s:1">
            <n-form-item label="失败上限">
              <n-input-number v-model:value="runtime.loginMaxAttempts" :min="1" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="窗口秒数">
              <n-input-number v-model:value="runtime.loginWindowSecs" :min="5" :max="86400" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="锁定秒数">
              <n-input-number v-model:value="runtime.loginLockSecs" :min="1" :max="86400" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="锁定上限">
              <n-input-number v-model:value="runtime.loginLockMaxSecs" :min="1" :max="86400" class="grow" />
            </n-form-item>
          </n-grid-item>
        </n-grid>
        <n-form-item label=" ">
          <n-button
            size="small"
            type="primary"
            :loading="saving === 'login'"
            @click="saveRuntime(
              ['loginMaxAttempts', 'loginWindowSecs', 'loginLockSecs', 'loginLockMaxSecs'],
              '登录限速已生效',
              'login',
            )"
          >保存登录限速</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="爬虫评分" class="section">
      <n-form label-placement="left" label-width="104" :show-feedback="false">
        <n-grid :cols="1" :x-gap="12" responsive="screen" item-responsive>
          <n-grid-item span="1 s:1">
            <n-form-item label="空 UA">
              <n-input-number v-model:value="runtime.botScoreEmpty" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="扫描器">
              <n-input-number v-model:value="runtime.botScoreScanner" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="无头浏览器">
              <n-input-number v-model:value="runtime.botScoreHeadless" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="HTTP 客户端">
              <n-input-number v-model:value="runtime.botScoreClient" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="爬虫">
              <n-input-number v-model:value="runtime.botScoreCrawler" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="浏览器">
              <n-input-number v-model:value="runtime.botScoreBrowser" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
          <n-grid-item span="1 s:1">
            <n-form-item label="未识别">
              <n-input-number v-model:value="runtime.botScoreUnknown" :min="0" :max="100" class="grow" />
            </n-form-item>
          </n-grid-item>
        </n-grid>
        <n-form-item label=" ">
          <n-button
            size="small"
            type="primary"
            :loading="saving === 'botscore'"
            @click="saveRuntime(
              [
                'botScoreEmpty', 'botScoreScanner', 'botScoreHeadless',
                'botScoreClient', 'botScoreCrawler', 'botScoreBrowser', 'botScoreUnknown',
              ],
              '爬虫评分已生效',
              'botscore',
            )"
          >保存爬虫评分</n-button>
        </n-form-item>
      </n-form>
      <div class="hint">各类 UA 的评分档位（0–100）；规则条件「爬虫评分 ≥ 阈值」按此分判定，保存即生效。</div>
    </n-card>

    <n-card :bordered="false" size="small" title="Under Attack" class="section">
      <n-form label-placement="left" label-width="104" :show-feedback="false">
        <n-form-item label="模式">
          <n-select
            v-model:value="attack.mode"
            class="grow"
            :options="[
              { label: '关闭', value: 'off' },
              { label: '挑战：503 + 校验页', value: 'challenge' },
              { label: '限速：按 IP 令牌桶', value: 'ratelimit' },
            ]"
          />
        </n-form-item>
        <n-form-item v-if="attack.mode === 'ratelimit'" label="限速 RPS">
          <n-input-number v-model:value="attack.rps" :min="1" :max="10000" class="grow">
            <template #suffix>次/秒/IP</template>
          </n-input-number>
        </n-form-item>
        <n-form-item label="白名单">
          <n-input
            v-model:value="attack.whitelist"
            type="textarea"
            class="grow"
            :autosize="{ minRows: 3, maxRows: 6 }"
            placeholder="每行一条：ip:10.0.0.0/8 或 path:/assets"
          />
        </n-form-item>
        <n-form-item label=" ">
          <n-button size="small" type="primary" :loading="saving === 'attack'" @click="saveAttack">
            保存 Under Attack
          </n-button>
        </n-form-item>
      </n-form>
      <div class="hint">只作用于站点流量；控制台与 API 不受影响。白名单优先于挑战与限速。</div>
    </n-card>

    <n-card :bordered="false" size="small" title="账户" class="section">
      <n-form label-placement="left" label-width="104">
        <n-form-item label="当前口令"><n-input v-model:value="pwd.current" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label="新口令"><n-input v-model:value="pwd.next" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label="确认口令"><n-input v-model:value="pwd.confirm" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label=" ">
          <n-button size="small" type="primary" @click="changePwd">修改口令</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="关于" class="section">
      <n-descriptions :column="1" size="small" label-placement="left">
        <n-descriptions-item label="版本">{{ info?.version }}（{{ info?.versionCode }}）</n-descriptions-item>
        <n-descriptions-item label="监听">{{ info?.listen }} · TLS {{ info?.tlsListen || '关' }}</n-descriptions-item>
        <n-descriptions-item label="数据目录">{{ info?.dataDir }}</n-descriptions-item>
      </n-descriptions>
    </n-card>
  </div>
</template>

<style scoped>
.section { margin-bottom: var(--sp-3); }
.row { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; }
.grow { flex: 1 1 auto; min-width: 0; }
/* 手机：标签收窄，控件占满剩余宽度，任何一行都不折行 */
@media (max-width: 560px) {
  :deep(.n-form-item-label) { width: 84px !important; }
  :deep(.n-input-number) { width: 100%; }
}
</style>