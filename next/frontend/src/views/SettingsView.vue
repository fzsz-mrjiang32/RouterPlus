<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import {
  NButton, NCard, NDescriptions, NDescriptionsItem, NForm, NFormItem, NInput, NInputNumber,
  NSpace, useMessage,
} from 'naive-ui'
import { api, type SystemInfo } from '../api'
import { formatTime } from '../utils/format'

const message = useMessage()
const info = ref<SystemInfo | null>(null)
const sampleRate = ref(0.05)
const savingRate = ref(false)
const consolePath = ref('/_console')
const savingConsole = ref(false)
const pwd = reactive({ current: '', next: '', confirm: '' })
const savingPwd = ref(false)

async function load() {
  try {
    const [settings, sys] = await Promise.all([api.getSettings(), api.systemInfo()])
    sampleRate.value = Number(settings.trafficSampleRate ?? 0.05)
    consolePath.value = String(settings.consolePath ?? '/_console')
    info.value = sys
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
}

async function saveRate() {
  savingRate.value = true
  try {
    await api.putSettings({ trafficSampleRate: sampleRate.value })
    message.success('采样率已保存，立即生效')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    savingRate.value = false
  }
}

async function saveConsole() {
  if (!/^\/[A-Za-z0-9\-._~]+(\/[A-Za-z0-9\-._~]+)*$/.test(consolePath.value.trim())) {
    message.warning('路径需以 / 开头，例如 /_console')
    return
  }
  savingConsole.value = true
  try {
    const saved = await api.putSettings({ consolePath: consolePath.value.trim() })
    const path = String(saved.consolePath ?? consolePath.value.trim())
    message.success('控制台路径已更新，正在跳转…')
    const hash = location.hash || '#/settings'
    setTimeout(() => { location.href = `${path}/${hash}` }, 500)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    savingConsole.value = false
  }
}

async function savePassword() {
  if (!pwd.current || !pwd.next) {
    message.warning('请填写当前口令与新口令')
    return
  }
  if (pwd.next !== pwd.confirm) {
    message.warning('两次输入的新口令不一致')
    return
  }
  savingPwd.value = true
  try {
    await api.changePassword({ currentPassword: pwd.current, newPassword: pwd.next })
    message.success('口令已修改，请重新登录')
    pwd.current = pwd.next = pwd.confirm = ''
  } catch (e) {
    message.error(e instanceof Error ? e.message : '修改失败')
  } finally {
    savingPwd.value = false
  }
}

async function clearCache() {
  try {
    await api.clearCache()
    message.success('响应缓存已清空')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '清理失败')
  }
}

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-header">
      <div>
        <h2 class="page-title">设置</h2>
        <div class="page-subtitle">运行参数、管理员口令与系统信息</div>
      </div>
    </div>

    <n-card title="流量采样" :bordered="false" size="small" class="mb-12px">
      <n-form inline label-placement="left" :show-feedback="false">
        <n-form-item label="明细采样率（0~1）">
          <n-input-number v-model:value="sampleRate" :min="0" :max="1" :step="0.01" style="width: 160px" />
        </n-form-item>
        <n-form-item>
          <n-button type="primary" :loading="savingRate" @click="saveRate">保存</n-button>
        </n-form-item>
      </n-form>
      <div class="muted text-12px mt-8px">聚合统计始终全量；明细表按该比例抽样落库。</div>
    </n-card>

    <n-card title="控制台路径" :bordered="false" size="small" class="mb-12px">
      <n-form inline label-placement="left" :show-feedback="false">
        <n-form-item label="访问前缀">
          <n-input v-model:value="consolePath" placeholder="/_console" style="width: 240px" />
        </n-form-item>
        <n-form-item>
          <n-button type="primary" :loading="savingConsole" @click="saveConsole">保存并跳转</n-button>
        </n-form-item>
      </n-form>
      <div class="muted text-12px mt-8px">
        面板整体（页面、接口、登录）都隐藏在这个前缀下，旧路径立即失效。系统控制台是内置兜底站点，不能从「站点」里删除；改这里即可。
      </div>
    </n-card>

    <n-card title="响应缓存" :bordered="false" size="small" class="mb-12px">
      <n-space align="center">
        <n-button @click="clearCache">清空缓存</n-button>
        <span class="muted text-12px">清空后所有站点重新回源</span>
      </n-space>
    </n-card>

    <n-card title="修改管理员口令" :bordered="false" size="small" class="mb-12px">
      <n-form label-placement="top" style="max-width: 420px">
        <n-form-item label="当前口令">
          <n-input v-model:value="pwd.current" type="password" show-password-on="click" />
        </n-form-item>
        <n-form-item label="新口令（至少 8 位）">
          <n-input v-model:value="pwd.next" type="password" show-password-on="click" />
        </n-form-item>
        <n-form-item label="确认新口令">
          <n-input v-model:value="pwd.confirm" type="password" show-password-on="click" />
        </n-form-item>
        <n-button type="primary" :loading="savingPwd" @click="savePassword">修改口令</n-button>
      </n-form>
    </n-card>

    <n-card title="系统信息" :bordered="false" size="small">
      <n-descriptions v-if="info" :column="2" label-placement="left" bordered size="small">
        <n-descriptions-item label="版本">{{ info.version }} ({{ info.versionCode }})</n-descriptions-item>
        <n-descriptions-item label="运行时长">{{ formatTime(Math.floor(Date.now() / 1000) - info.uptimeSecs) }} 起</n-descriptions-item>
        <n-descriptions-item label="数据面监听">{{ info.listen }}</n-descriptions-item>
        <n-descriptions-item label="TLS 监听">{{ info.tlsListen || '未启用' }}</n-descriptions-item>
        <n-descriptions-item label="管理面监听">{{ info.adminListen }}</n-descriptions-item>
        <n-descriptions-item label="数据目录">{{ info.dataDir }}</n-descriptions-item>
      </n-descriptions>
    </n-card>
  </div>
</template>
