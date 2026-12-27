<script setup lang="ts">
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NForm, NFormItem, NInput, useMessage } from 'naive-ui'
import { LockKeyhole, UserRound } from '@lucide/vue'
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
  <div class="login">
    <div class="login-glow" aria-hidden="true" />

    <section class="login-card">
      <header class="login-head">
        <img src="/icon-512.png" alt="RouterPlus" width="40" height="40" style="border-radius: 10px" />
        <div>
          <h1 class="login-title">RouterPlus</h1>
          <p class="login-sub">自托管流量控制台</p>
        </div>
      </header>

      <n-form label-placement="top" size="large" @submit.prevent="submit">
        <n-form-item label="用户名">
          <n-input v-model:value="username" placeholder="admin" autocomplete="username">
            <template #prefix><UserRound :size="15" /></template>
          </n-input>
        </n-form-item>
        <n-form-item label="口令">
          <n-input
            v-model:value="password"
            type="password"
            autocomplete="current-password"
            show-password-on="click"
            placeholder="管理员口令"
            @keyup.enter="submit"
          >
            <template #prefix><LockKeyhole :size="15" /></template>
          </n-input>
        </n-form-item>
        <n-button type="primary" size="large" block :loading="loading" class="login-submit" @click="submit">
          登录
        </n-button>
      </n-form>

      <footer class="login-foot">
        首次启动的随机口令见 <span class="mono">data/admin-password</span>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.login {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 100vh;
  padding: var(--sp-5);
  overflow: hidden;
}

/* 一层很淡的品牌光晕：给纯色背景一点纵深，不抢表单注意力 */
.login-glow {
  position: absolute;
  width: 720px;
  height: 720px;
  border-radius: 50%;
  background: radial-gradient(circle, var(--brand-soft), transparent 62%);
  filter: blur(10px);
  pointer-events: none;
}

.login-card {
  position: relative;
  width: min(380px, 100%);
  padding: var(--sp-7) var(--sp-6) var(--sp-6);
  border: 1px solid var(--line-soft);
  border-radius: var(--r-hero);
  background: var(--surface);
  box-shadow: var(--shadow-2);
}

.login-head {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-bottom: var(--sp-5);
}

.login-title {
  margin: 0;
  font-size: var(--fs-2xl);
  font-weight: 700;
  letter-spacing: -0.03em;
  color: var(--ink);
  line-height: 1.15;
}

.login-sub {
  margin: 2px 0 0;
  font-size: var(--fs-sm);
  color: var(--muted);
}

.login-submit {
  margin-top: var(--sp-2);
}

.login-foot {
  margin-top: var(--sp-5);
  padding-top: var(--sp-4);
  border-top: 1px solid var(--line-soft);
  font-size: var(--fs-xs);
  color: var(--muted);
  text-align: center;
}
</style>