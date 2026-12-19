<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { NAlert, NButton, NCard, NColorPicker, NDescriptions, NDescriptionsItem, NForm, NFormItem, NInput, NRadioButton, NRadioGroup, NSelect, NSpace, NTag, useMessage } from 'naive-ui'
import { useThemeStore } from '../stores/theme'
import { api } from '../api'
import { useAuthStore } from '../stores/auth'

const auth = useAuthStore()
const router = useRouter()
const message = useMessage()
const themeStore = useThemeStore()
const me = ref<{ username: string; role: string; avatar?: string } | null>(null)
const avatarInput = ref<HTMLInputElement | null>(null)
const initial = computed(() => (auth.username || 'A').slice(0, 1).toUpperCase())

async function onAvatarPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  if (file.size > 256 * 1024) {
    message.warning('头像不能超过 256 KiB')
    input.value = ''
    return
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
  try {
    await api.setAvatar(dataUrl)
    auth.avatar = dataUrl
    message.success('头像已更新')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '上传失败')
  } finally {
    input.value = ''
  }
}

async function clearAvatar() {
  try {
    await api.clearAvatar()
    auth.avatar = ''
    message.success('头像已移除')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '操作失败')
  }
}
const form = reactive({ currentPassword: '', newPassword: '', confirm: '' })

/** 主色为空 = 跟随品牌令牌；选择器需要显示实际颜色，所以读一次计算值 */
const primaryModel = computed({
  get: () =>
    themeStore.primary ||
    getComputedStyle(document.documentElement).getPropertyValue('--brand').trim(),
  set: (v: string) => {
    themeStore.primary = v
  },
})

async function load() {
  try {
    me.value = await api.me()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  }
}

async function submit() {
  if (form.newPassword.length < 8) return message.warning('新口令至少 8 位')
  if (form.newPassword !== form.confirm) return message.warning('两次输入不一致')
  try {
    await api.changePassword({ currentPassword: form.currentPassword, newPassword: form.newPassword })
    message.success('口令已更新，其它设备的会话已失效')
    form.currentPassword = ''
    form.newPassword = ''
    form.confirm = ''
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
        <h2 class="page-title">个人资料</h2>
        <div class="page-sub">当前账号、角色与口令</div>
      </div>
      <n-button tertiary @click="router.push('/')">返回概览</n-button>
    </div>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-descriptions :column="1" label-placement="left" size="small">
        <n-descriptions-item label="用户名">{{ me?.username ?? auth.username ?? '-' }}</n-descriptions-item>
        <n-descriptions-item label="角色">
          <n-tag size="small" :bordered="false" :type="me?.role === 'admin' ? 'success' : 'default'">
            {{ me?.role === 'admin' ? '管理员（可写）' : '只读' }}
          </n-tag>
        </n-descriptions-item>
        <n-descriptions-item label="会话">
          服务端会话（令牌只存哈希）；改口令会吊销其它设备
        </n-descriptions-item>
      </n-descriptions>
    </n-card>

    <n-card :bordered="false" size="small" title="外观" class="mb-12px">
      <n-space align="center">
        <span class="text-13px">主题</span>
        <n-radio-group v-model:value="themeStore.mode" size="small">
          <n-radio-button value="light">浅色</n-radio-button>
          <n-radio-button value="dark">深色</n-radio-button>
          <n-radio-button value="auto">跟随系统</n-radio-button>
        </n-radio-group>
        <span class="hint">本机与服务端双写</span>
      </n-space>
      <n-space align="center" class="mt-10px">
        <span class="text-13px">主色</span>
        <n-color-picker v-model:value="primaryModel" :show-alpha="false" class="w-140px" />
        <n-button text type="primary" @click="themeStore.primary = ''">恢复默认</n-button>
        <span class="text-13px">圆角</span>
        <n-select v-model:value="themeStore.radius" class="w-110px" :options="[{ label: '小', value: 'small' }, { label: '中', value: 'medium' }, { label: '大', value: 'large' }]" />
        <span class="text-13px">按钮尺寸</span>
        <n-select v-model:value="themeStore.buttonSize" class="w-110px" :options="[{ label: '紧凑', value: 'tiny' }, { label: '标准', value: 'small' }, { label: '宽大', value: 'medium' }]" />
      </n-space>
    </n-card>

    <n-card :bordered="false" size="small" title="修改口令">
      <n-form label-placement="left" label-width="96">
        <n-form-item label="当前口令"><n-input v-model:value="form.currentPassword" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label="新口令"><n-input v-model:value="form.newPassword" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label="确认新口令"><n-input v-model:value="form.confirm" type="password" show-password-on="click" /></n-form-item>
        <n-space justify="end"><n-button type="primary" @click="submit">保存</n-button></n-space>
      </n-form>
    </n-card>

    <n-alert v-if="me?.role !== 'admin'" :bordered="false" class="mt-12px" type="info">
      只读账号可以查看所有页面，但不能执行写操作；需要写权限请联系管理员调整角色。
    </n-alert>
  </div>
</template>
