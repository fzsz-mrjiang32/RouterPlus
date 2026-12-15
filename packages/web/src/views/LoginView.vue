<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { NInput } from 'naive-ui';
import { t } from '../i18n';
import { ApiError } from '../api';
import { useAuthStore } from '../stores/auth';
import BrandLogo from '../components/BrandLogo.vue';

const password = ref('');
const error = ref('');
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

async function submit(): Promise<void> {
  error.value = '';
  if (!password.value) {
    error.value = t('login.error');
    return;
  }
  try {
    await auth.login(password.value);
    const next = typeof route.query.next === 'string' ? route.query.next : '/';
    await router.replace(next);
  } catch (e) {
    error.value = e instanceof ApiError ? e.message : t('login.error');
  }
}
</script>

<template>
  <div class="login-page">
    <div class="blobs" aria-hidden="true">
      <div class="blob blob--blue"></div>
      <div class="blob blob--green"></div>
    </div>

    <div class="login-card">
      <!-- 品牌标识：内联 SVG，颜色走 currentColor + var(--accent)，随主题自动适配 -->
      <BrandLogo :size="44" class="login-brand" :title="t('app.name')" />

      <h1 class="login-title">{{ t('login.title') }}</h1>

      <NInput
        v-model:value="password"
        type="password"
        :placeholder="t('login.placeholder')"
        show-password-on="click"
        autofocus
        class="login-input"
        :class="{ 'is-error': !!error }"
        @keyup.enter="submit"
      />

      <p v-if="error" class="login-error">{{ error }}</p>

      <button class="btn btn--primary login-submit" :disabled="auth.loading" @click="submit">
        {{ auth.loading ? t('common.loading') : t('login.submit') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 登录页背景/卡片一律走令牌：dark / oled 下自动跟随，不再出现浅色硬编码残留 */
.login-page {
  background: var(--bg);
  color: var(--ink);
}
.login-brand {
  margin-bottom: 20px;
  /* currentColor 取 --ink：浅色主题深墨、dark/oled 主题浅墨，无需分支 */
  color: var(--ink);
  filter: drop-shadow(0 8px 18px var(--accent-16));
}
.login-title {
  margin: 0 0 20px;
  font-size: var(--text-2xl);
  font-weight: 700;
  letter-spacing: -0.01em;
}
.login-input :deep(.n-input) {
  height: var(--ctl-h-lg);
  padding: 0 var(--ctl-pad-x);
}
.login-input :deep(.n-input__input-el) {
  font-size: var(--text-md);
  letter-spacing: 0.08em;
}
.login-input.is-error :deep(.n-input) {
  box-shadow: 0 0 0 1px #e0483f inset, 0 0 0 3.5px rgba(224, 72, 63, 0.1);
  background: var(--surface);
}
.login-submit {
  width: 100%;
  height: var(--ctl-h-lg);
  margin-top: 20px;
}
</style>
