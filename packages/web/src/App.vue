<script setup lang="ts">
import { computed, watch } from 'vue';
import { RouterView } from 'vue-router';
import { darkTheme, NConfigProvider, type GlobalThemeOverrides } from 'naive-ui';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import en from 'element-plus/es/locale/lang/en';
import { locale } from './i18n';
import { useThemeStore } from './stores/theme';
import { buildNaiveDarkTheme, buildNaiveLightTheme } from './ui/naive-theme';
import { syncDiscreteTheme } from './ui/feedback';
import OnboardingGuide from './components/OnboardingGuide.vue';

/** Element Plus 内置文案（加载中 / 无数据 / 分页等）跟随界面语言 */
const elLocale = computed(() => (locale.value === 'zh' ? zhCn : en));

const theme = useThemeStore();

/**
 * v2.0.0-b2：Naive UI 控件主题与 Element Plus 共用同一套令牌 + 用户 accent。
 * 这样两库控件在浅色/深色/自定义强调色下都保持一致，避免「两套蓝」。
 */
const naiveTheme = computed(() => (theme.mode === 'dark' ? darkTheme : null));
const naiveOverrides = computed<GlobalThemeOverrides>(() =>
  theme.mode === 'dark' ? buildNaiveDarkTheme(theme.accentColor) : buildNaiveLightTheme(theme.accentColor),
);

// 离散 API（ElMessage/ElMessageBox）脱离组件树，需手动同步主题
watch(
  [() => theme.mode, () => theme.accentColor],
  () => syncDiscreteTheme(theme.mode === 'dark', theme.accentColor),
  { immediate: true },
);
</script>

<template>
  <el-config-provider :locale="elLocale">
    <NConfigProvider :theme="naiveTheme" :theme-overrides="naiveOverrides">
      <RouterView />
      <!-- v2.0.0-a3：首次进入的新手引导（可跳过，完成后不再自动弹） -->
      <OnboardingGuide />
    </NConfigProvider>
  </el-config-provider>
</template>
