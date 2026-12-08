<script setup lang="ts">
import { computed } from 'vue';
import { RouterView } from 'vue-router';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import en from 'element-plus/es/locale/lang/en';
import { locale } from './i18n';

/** Element Plus 内置文案（加载中 / 无数据 / 分页等）跟随界面语言 */
const elLocale = computed(() => (locale.value === 'zh' ? zhCn : en));
</script>

<template>
  <el-config-provider :locale="elLocale">
    <RouterView />
  </el-config-provider>
</template>
