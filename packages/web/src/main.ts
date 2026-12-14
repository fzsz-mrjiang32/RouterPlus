import { createApp } from 'vue';
import { createPinia } from 'pinia';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import 'element-plus/theme-chalk/dark/css-vars.css';

import App from './App.vue';
import { router } from './router';
import { initLocale } from './i18n';
// UnoCSS 令牌化原子样式层：所有类都引用 style.css 的设计令牌，
// 必须放在 style.css 之前，让组件里已有的 scoped 样式仍可按需覆盖。
import 'virtual:uno.css';
import './style.css';
import './styles/dark.css';
import './styles/element-overrides.css';
import { useThemeStore } from './stores/theme';
import { applyUiDensity } from './composables/useUiDensity';
import { CONSOLE_BASE } from './base';

// 开发态 index.html 不会被服务端注入，兜底替换控制台前缀占位符
const consoleWindow = window as unknown as { __CONSOLE_BASE__?: string };
if (typeof consoleWindow.__CONSOLE_BASE__ === 'string' && consoleWindow.__CONSOLE_BASE__.includes('__CONSOLE_BASE_TOKEN__')) {
  consoleWindow.__CONSOLE_BASE__ = '/_console';
}
// favicon 的 href 使用独立占位符（服务端只替换 __CONSOLE_BASE_TOKEN__）
const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
if (icon?.getAttribute('href')?.includes('__CONSOLE_BASE__')) {
  icon.setAttribute('href', `${CONSOLE_BASE}/favicon.svg`);
}

initLocale();
// 控件尺寸先落到默认档位：登录页在拿到配置前也要有一套确定的高度，
// 避免「登录页 38px → 登录后变 44px」的跳动。登录后由 AppShell 拉配置覆盖。
applyUiDensity(undefined);

const pinia = createPinia();
useThemeStore(pinia).init();

const app = createApp(App);
app.use(pinia);
app.use(router);
app.use(ElementPlus);
app.mount('#app');
