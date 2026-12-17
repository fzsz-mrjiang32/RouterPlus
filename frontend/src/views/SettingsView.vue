<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { NButton, NCard, NDescriptions, NDescriptionsItem, NForm, NFormItem, NInput, NInputNumber, NSpace, NSwitch, useMessage } from 'naive-ui'
import { api, type SystemInfo } from '../api'

const message = useMessage()
const info = ref<SystemInfo | null>(null)
const sampleRate = ref(0.05)
const consolePath = ref('/_console')
const captureMaxBytes = ref(4096)
const cacheMaxEntries = ref(256)
const cacheMaxBodyBytes = ref(524288)
const banAllowLoopback = ref(true)
const login = reactive({ maxAttempts: 5, windowSecs: 300, lockSecs: 60, lockMaxSecs: 1800 })
const underAttack = ref('off')
const uaWhitelist = ref('')
const uaRate = ref(60)
const pwd = reactive({ current: '', next: '', confirm: '' })
const saving = ref(false)

async function load() {
  try {
    const [settings, sys] = await Promise.all([api.getSettings(), api.systemInfo()])
    sampleRate.value = Number(settings.trafficSampleRate ?? 0.05)
    consolePath.value = String(settings.consolePath ?? '/_console')
    captureMaxBytes.value = Number(settings.captureMaxBytes ?? 4096)
    cacheMaxEntries.value = Number(settings.cacheMaxEntries ?? 256)
    cacheMaxBodyBytes.value = Number(settings.cacheMaxBodyBytes ?? 524288)
    banAllowLoopback.value = Boolean(settings.banAllowLoopback ?? true)
    login.maxAttempts = Number(settings.loginMaxAttempts ?? 5)
    login.windowSecs = Number(settings.loginWindowSecs ?? 300)
    login.lockSecs = Number(settings.loginLockSecs ?? 60)
    login.lockMaxSecs = Number(settings.loginLockMaxSecs ?? 1800)
    underAttack.value = String(settings.underAttack ?? 'off')
    uaWhitelist.value = String(settings.underAttackWhitelist ?? '')
    uaRate.value = Number(settings.underAttackRatePerMin ?? 60)
    info.value = sys
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
}

async function save(patch: Record<string, unknown>, tip: string) {
  saving.value = true
  try {
    await api.putSettings(patch)
    message.success(tip)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}

async function changePwd() {
  if (pwd.next.length < 8) return message.warning('新口令至少 8 位')
  if (pwd.next !== pwd.confirm) return message.warning('两次输入不一致')
  await save({}, '') // 占位，下面走专用接口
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
    <div class="page-header">
      <div>
        <h2 class="page-title">设置</h2>
      </div>
    </div>

    <n-card :bordered="false" size="small" title="常规" class="section">
      <n-form label-placement="left" label-width="110" :show-feedback="false">
        <n-form-item label="控制台路径">
          <n-space align="center" :size="10">
            <n-input v-model:value="consolePath" placeholder="/_console" style="width: 220px" />
            <n-button size="small" :loading="saving" @click="save({ consolePath }, '控制台路径已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="说明">
          <span class="hint">保存后立即生效，旧地址会回落到数据面。</span>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="观测" class="section">
      <n-form label-placement="left" label-width="110" :show-feedback="false">
        <n-form-item label="流量采样率">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="sampleRate" :min="0" :max="1" :step="0.01" style="width: 140px" />
            <n-button size="small" :loading="saving" @click="save({ trafficSampleRate: sampleRate }, '采样率已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="缓存条目上限">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="cacheMaxEntries" :min="1" :max="65536" style="width: 150px" />
            <n-button size="small" :loading="saving" @click="save({ cacheMaxEntries }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="单条缓存上限">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="cacheMaxBodyBytes" :min="0" :max="67108864" :step="1024" style="width: 170px" />
            <span class="hint">字节</span>
            <n-button size="small" :loading="saving" @click="save({ cacheMaxBodyBytes }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="证据响应体上限">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="captureMaxBytes" :min="0" :max="1048576" :step="512" style="width: 160px" />
            <span class="hint">字节</span>
            <n-button size="small" :loading="saving" @click="save({ captureMaxBytes }, '采集上限已保存')">保存</n-button>
          </n-space>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="Under Attack" class="section">
      <n-form label-placement="left" label-width="130" :show-feedback="false">
        <n-form-item label="模式">
          <n-space align="center" :size="10">
            <n-select v-model:value="underAttack" style="width: 180px" :options="[{label:'关闭',value:'off'},{label:'JS 挑战',value:'challenge'},{label:'限速',value:'ratelimit'}]" />
            <n-button size="small" :loading="saving" @click="save({ underAttack }, '已切换')">应用</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="白名单">
          <n-space align="center" :size="10">
            <n-input v-model:value="uaWhitelist" placeholder="IP/CIDR，逗号分隔" style="width: 260px" />
            <n-button size="small" :loading="saving" @click="save({ underAttackWhitelist: uaWhitelist }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="每分钟配额">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="uaRate" :min="1" :max="100000" style="width: 140px" />
            <n-button size="small" :loading="saving" @click="save({ underAttackRatePerMin: uaRate }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="安全" class="section">
      <n-form label-placement="left" label-width="130" :show-feedback="false">
        <n-form-item label="环回地址放行">
          <n-space align="center" :size="10">
            <n-switch v-model:value="banAllowLoopback" />
            <n-button size="small" :loading="saving" @click="save({ banAllowLoopback }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="登录失败次数">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="login.maxAttempts" :min="1" :max="1000" style="width: 120px" />
            <n-button size="small" :loading="saving" @click="save({ loginMaxAttempts: login.maxAttempts }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="计数窗口（秒）">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="login.windowSecs" :min="1" :max="86400" style="width: 120px" />
            <n-button size="small" :loading="saving" @click="save({ loginWindowSecs: login.windowSecs }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="锁定时长（秒）">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="login.lockSecs" :min="1" :max="86400" style="width: 120px" />
            <n-button size="small" :loading="saving" @click="save({ loginLockSecs: login.lockSecs }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
        <n-form-item label="锁定上限（秒）">
          <n-space align="center" :size="10">
            <n-input-number v-model:value="login.lockMaxSecs" :min="1" :max="86400" style="width: 120px" />
            <n-button size="small" :loading="saving" @click="save({ loginLockMaxSecs: login.lockMaxSecs }, '已保存')">保存</n-button>
          </n-space>
        </n-form-item>
      </n-form>
    </n-card>

    <n-card :bordered="false" size="small" title="账户" class="section">
      <n-form label-placement="left" label-width="110">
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
.section { margin-bottom: 12px; }
.hint { font-size: 12px; opacity: 0.55; }
</style>
