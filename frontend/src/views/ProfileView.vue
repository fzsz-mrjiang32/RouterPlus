<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { NAlert, NButton, NCard, NDescriptions, NDescriptionsItem, NForm, NFormItem, NInput, NTag, useMessage } from 'naive-ui'
import { api } from '../api'
import { useAuthStore } from '../stores/auth'

const auth = useAuthStore()
const router = useRouter()
const message = useMessage()
const me = ref<{ username: string; role: string; avatar?: string } | null>(null)
const avatarInput = ref<HTMLInputElement | null>(null)
const initial = computed(() => (auth.username || 'A').slice(0, 1).toUpperCase())
const form = reactive({ currentPassword: '', newPassword: '', confirm: '' })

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
    message.error(e instanceof Error ? e.message : '移除失败')
  }
}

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
        <div class="page-sub">当前账号、角色、头像与口令；外观在「设置 → 外观」</div>
      </div>
      <n-button tertiary @click="router.push({ name: 'dashboard' })">返回概览</n-button>
    </div>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-descriptions :column="1" label-placement="left" size="small">
        <n-descriptions-item label="用户名">{{ me?.username ?? auth.username ?? '-' }}</n-descriptions-item>
        <n-descriptions-item label="角色">
          <n-tag size="small" :bordered="false" :type="me?.role === 'admin' ? 'success' : 'default'">
            {{ me?.role === 'admin' ? '管理员（可写）' : '只读' }}
          </n-tag>
        </n-descriptions-item>
        <n-descriptions-item label="头像">
          <div class="row">
            <img v-if="auth.avatar" :src="auth.avatar" alt="头像" class="avatar-img" />
            <span v-else class="avatar-letter">{{ initial }}</span>
            <input ref="avatarInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="onAvatarPicked" />
            <n-button size="tiny" @click="avatarInput?.click()">上传头像</n-button>
            <n-button v-if="auth.avatar" size="tiny" quaternary @click="clearAvatar">移除</n-button>
          </div>
        </n-descriptions-item>
        <n-descriptions-item label="会话">
          登录状态存在服务端，改口令后其它设备要重新登录
        </n-descriptions-item>
      </n-descriptions>
    </n-card>

    <n-card :bordered="false" size="small" title="修改口令">
      <n-form label-placement="left" label-width="96">
        <n-form-item label="当前口令"><n-input v-model:value="form.currentPassword" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label="新口令"><n-input v-model:value="form.newPassword" type="password" show-password-on="click" /></n-form-item>
        <n-form-item label="确认新口令"><n-input v-model:value="form.confirm" type="password" show-password-on="click" /></n-form-item>
        <div class="row"><n-button type="primary" @click="submit">保存</n-button></div>
      </n-form>
    </n-card>

    <n-alert v-if="me?.role !== 'admin'" :bordered="false" class="mt-12px" type="info">
      只读账号可以查看所有页面，但不能执行写操作；需要写权限请联系管理员调整角色。
    </n-alert>
  </div>
</template>

<style scoped>
.mb-12px { margin-bottom: var(--sp-3); }
.mt-12px { margin-top: var(--sp-3); }
.avatar-img { width: 36px; height: 36px; border-radius: var(--r-pill); object-fit: cover; }
.avatar-letter {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: var(--r-pill);
  background: var(--brand-soft);
  color: var(--brand);
  font-weight: 700;
}
</style>
