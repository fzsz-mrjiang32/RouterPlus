<script setup lang="ts">
/** 第 3 步：按 tlsListen 决定阻断/可选 ACME 与自签；不承诺自动续期（PRD 顶部事实校对）。 */
import { onMounted } from 'vue'
import { NAlert, NForm, NFormItem, NInput, NInputNumber, NRadioGroup, NRadioButton, useMessage } from 'naive-ui'
import { api } from '../../api'
import type { HttpsMode, WizardState } from '../site/wizard-state'

const props = defineProps<{ state: WizardState }>()
const message = useMessage()

onMounted(async () => {
  try {
    const sys = await api.systemInfo()
    props.state.tlsListen = sys.tlsListen ?? ''
    props.state.infoLoaded = true
  } catch {
    props.state.tlsListen = ''
    props.state.infoLoaded = true
  }
})

function pick(mode: HttpsMode) {
  props.state.https.mode = mode
  if (mode === 'acme' && !props.state.https.email) {
    props.state.https.email = ''
  }
}

async function validate(): Promise<boolean> {
  if (!props.state.tlsListen) {
    props.state.https.mode = 'skip'
    return true
  }
  if (props.state.https.mode === 'skip') return true
  if (props.state.https.mode === 'self') {
    if (!props.state.https.domain.trim()) {
      message.error('证书主域名不能为空')
      return false
    }
    if (props.state.https.domain.includes('://') || props.state.https.domain.includes('/')) {
      message.error('证书主域名只填主机名，不要带协议或路径')
      return false
    }
    const days = Number(props.state.https.days)
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      message.error('天数要在 1 到 3650 之间')
      return false
    }
  }
  if (props.state.https.mode === 'acme') {
    if (!props.state.https.domain.trim()) {
      message.error('ACME 域名不能为空')
      return false
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(props.state.https.email.trim())) {
      message.error('填写 ACME 账户邮箱，用于接收到期提醒')
      return false
    }
  }
  return true
}

defineExpose({ validate })
</script>

<template>
  <div class="stack">
    <div class="hint">
      TLS 只在 rp.toml 配置了 tls_listen 时存在；控制台不能热改这个端口，改完配置需要重启。
    </div>

    <n-alert v-if="state.infoLoaded && !state.tlsListen" type="warning" :bordered="false">
      这台机器没有监听 TLS 端口（rp.toml 的 tls_listen 为空），证书签了也不能用。改完配置重启后再回来。本步只能跳过。
    </n-alert>

    <template v-else>
      <n-radio-group :value="state.https.mode" @update:value="(v: HttpsMode) => pick(v)">
        <div class="opt"><n-radio-button value="self">生成自签证书</n-radio-button>
          <span class="hint">内网 / 调试可用，浏览器会提示不受信任</span></div>
        <div class="opt"><n-radio-button value="acme">用 ACME HTTP-01 签发</n-radio-button>
          <span class="hint">需 tls_listen 已配置且域名 80 端口可从公网访问；没有到期自动续期</span></div>
        <div class="opt"><n-radio-button value="skip">先跳过，稍后配证书</n-radio-button>
          <span class="hint">完成后会给出证书页入口，域名已预填</span></div>
      </n-radio-group>

      <n-form v-if="state.https.mode === 'self'" label-placement="top" :show-feedback="false">
        <n-form-item label="主域名">
          <n-input v-model:value="state.https.domain" placeholder="demo.example.com" />
        </n-form-item>
        <n-form-item label="备用域名（逗号分隔）">
          <n-input v-model:value="state.https.altNames" placeholder="www.demo.example.com" />
        </n-form-item>
        <n-form-item label="有效天数（1..3650）">
          <n-input-number v-model:value="state.https.days" :min="1" :max="3650" class="w-full" />
        </n-form-item>
      </n-form>

      <n-form v-else-if="state.https.mode === 'acme'" label-placement="top" :show-feedback="false">
        <n-form-item label="主域名">
          <n-input v-model:value="state.https.domain" placeholder="demo.example.com" />
        </n-form-item>
        <n-form-item label="ACME 账户邮箱">
          <n-input v-model:value="state.https.email" placeholder="ops@example.com" />
        </n-form-item>
        <div class="hint">HTTP-01 签发是异步任务，完成后在证书页查状态；到期需要重新签发，没有自动续期。</div>
      </n-form>
    </template>
  </div>
</template>

<style scoped>
.opt { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-3); margin-bottom: var(--sp-2); }
</style>
