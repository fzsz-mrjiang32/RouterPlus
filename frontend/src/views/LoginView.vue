<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NCard, NForm, NFormItem, NInput, useMessage } from 'naive-ui'
import { useAuthStore } from '../stores/auth'

const auth = useAuthStore()
const router = useRouter()
const route = useRoute()
const message = useMessage()

const username = ref('admin')
const password = ref('')
const loading = ref(false)

async function submit() {
  if (!password.value) {
    message.warning('请输入口令')
    return
  }
  loading.value = true
  try {
    await auth.login(username.value, password.value)
    message.success('登录成功')
    router.push(String(route.query.redirect || '/dashboard'))
  } catch (e) {
    message.error(e instanceof Error ? e.message : '登录失败')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="min-h-full flex items-center justify-center bg-#f5f6f9">
    <n-card title="RouterPlus++ 控制台" class="w-360px" :bordered="false" :segmented="{ content: true }">
      <n-form label-placement="top" @submit.prevent="submit">
        <n-form-item label="用户名">
          <n-input v-model:value="username" placeholder="admin" />
        </n-form-item>
        <n-form-item label="口令">
          <n-input v-model:value="password" type="password" show-password-on="click" placeholder="管理员口令" @keyup.enter="submit" />
        </n-form-item>
        <n-button type="primary" block :loading="loading" @click="submit">登录</n-button>
      </n-form>
      <template #footer>
        <span class="muted text-12px">首次启动的随机口令见 data/admin-password</span>
      </template>
    </n-card>
  </div>
</template>
