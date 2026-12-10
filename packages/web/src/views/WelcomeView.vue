<script setup lang="ts">
/**
 * v0.11.8：欢迎主页。
 *
 * - 常用页面快捷链接（路由卡）；
 * - 文档提示（指向设置页的内置文档 section）；
 * - 一言问候语：客户端直接请求公共一言 API（hitokoto），失败自动 fallback
 *   到本地按语言预置的问候语，绝不因为外网不可达而留白或报错。
 */
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import LucideIcon from '../components/LucideIcon.vue';
import { locale, t } from '../i18n';

interface QuickLink {
  path: string;
  icon: string;
  titleKey: string;
  descKey: string;
}

const quickLinks: QuickLink[] = [
  { path: '/overview', icon: 'layout-dashboard', titleKey: 'nav.overview', descKey: 'welcome.descOverview' },
  { path: '/traffic', icon: 'activity', titleKey: 'nav.traffic', descKey: 'welcome.descTraffic' },
  { path: '/rules', icon: 'filter', titleKey: 'nav.rules', descKey: 'welcome.descRules' },
  { path: '/sessions', icon: 'users', titleKey: 'nav.sessions', descKey: 'welcome.descSessions' },
  { path: '/gateway', icon: 'globe', titleKey: 'nav.gatewaySites', descKey: 'welcome.descGateway' },
  { path: '/rules?tab=strategy', icon: 'file-code', titleKey: 'nav.strategy', descKey: 'welcome.descStrategy' },
  { path: '/settings', icon: 'settings', titleKey: 'nav.settings', descKey: 'welcome.descSettings' },
];

/** 一言：加载中 / 成功文本 / 失败回退 */
const hitokoto = ref<string>('');
const hitokotoFromApi = ref(false);
const loading = ref(true);

const FALLBACKS: Record<'zh' | 'en', string[]> = {
  zh: [
    '配置好站点，把客户端代理指向监听端口，就能开始抓流量了。',
    '规则匹配 + 身份归集，流量里的每个请求都有迹可循。',
    '外网不可达时，内置文档仍然随时可查。',
    '从一条真实流量生成策略，比手写更快。',
  ],
  en: [
    'Set up a site, point your client proxy at the listen port, and you are ready.',
    'Rule matching plus identity merge — every request is traceable.',
    'The built-in docs stay available even when the internet is not.',
    'Generate a strategy from a real request instead of writing one by hand.',
  ],
};

function fallbackQuote(): string {
  const list = FALLBACKS[locale.value === 'en' ? 'en' : 'zh'];
  return list[Math.floor(Math.random() * list.length)] ?? list[0];
}

onMounted(async () => {
  // 客户端公共 API：一言（hitokoto）——仅在浏览器侧请求，服务端渲染/离线自动 fallback
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch('https://v1.hitokoto.cn/?c=d&c=i&c=k&encode=json', {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { hitokoto?: string; from?: string };
    const text = String(data.hitokoto ?? '').trim();
    if (!text) throw new Error('empty');
    hitokoto.value = data.from ? `${text} —— ${data.from}` : text;
    hitokotoFromApi.value = true;
  } catch {
    hitokoto.value = fallbackQuote();
    hitokotoFromApi.value = false;
  } finally {
    window.clearTimeout(timer);
    loading.value = false;
  }
});

const greeting = computed(() => t('welcome.greeting'));
</script>

<template>
  <div class="welcome">
    <section class="hero">
      <div class="hero-badge mono">cloudctl</div>
      <h1>{{ greeting }}</h1>
      <p class="hero-sub">{{ t('welcome.subtitle') }}</p>
      <blockquote class="quote" :class="{ 'quote--api': hitokotoFromApi }">
        <LucideIcon name="quote" :size="14" />
        <span>{{ loading ? t('welcome.quoteLoading') : hitokoto }}</span>
      </blockquote>
    </section>

    <section class="section">
      <h2 class="section-title">{{ t('welcome.quickTitle') }}</h2>
      <div class="quick-grid">
        <RouterLink v-for="link in quickLinks" :key="link.path" :to="link.path" class="quick-card">
          <span class="quick-icon"><LucideIcon :name="link.icon" :size="18" /></span>
          <span class="quick-text">
            <span class="quick-title">{{ t(link.titleKey) }}</span>
            <span class="quick-desc">{{ t(link.descKey) }}</span>
          </span>
          <LucideIcon name="chevron-right" :size="15" class="quick-arrow" />
        </RouterLink>
      </div>
    </section>

    <section class="docs-tip">
      <span class="docs-icon"><LucideIcon name="book-open" :size="18" /></span>
      <div class="docs-text">
        <div class="docs-title">{{ t('welcome.docsTitle') }}</div>
        <div class="docs-desc">{{ t('welcome.docsDesc') }}</div>
      </div>
      <RouterLink to="/settings?section=docs" class="btn btn--sm">{{ t('welcome.docsOpen') }}</RouterLink>
    </section>
  </div>
</template>

<style scoped>
.welcome {
  display: flex;
  flex-direction: column;
  gap: 24px;
}
.hero {
  padding: 26px 28px;
  border-radius: 18px;
  border: 1px solid var(--line);
  background:
    radial-gradient(120% 120% at 100% 0%, var(--accent-8, rgba(47, 92, 246, 0.1)) 0%, transparent 60%),
    var(--surface);
  box-shadow: var(--shadow-soft);
}
.hero-badge {
  display: inline-block;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--accent);
  padding: 3px 9px;
  border: 1px solid var(--accent-8, rgba(47, 92, 246, 0.18));
  border-radius: 999px;
}
.hero h1 {
  margin: 14px 0 6px;
  font-size: clamp(22px, 3.4vw, 32px);
  letter-spacing: -0.02em;
}
.hero-sub {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
  line-height: 1.7;
}
.quote {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 18px 0 0;
  padding: 12px 14px;
  border-left: 3px solid var(--line);
  border-radius: 0 10px 10px 0;
  background: var(--field);
  font-size: 12.5px;
  color: var(--ink-2);
  line-height: 1.6;
}
.quote--api {
  border-left-color: var(--accent);
}
.quote :deep(svg) {
  flex: none;
  color: var(--muted);
}
.section-title {
  font-size: 14px;
  margin: 0 0 12px;
}
.quick-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.quick-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  color: var(--ink);
  text-decoration: none;
  box-shadow: var(--shadow-soft);
  transition: transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}
.quick-card:hover {
  transform: translateY(-2px);
  border-color: var(--accent);
  box-shadow: 0 14px 30px -18px rgba(16, 24, 40, 0.5);
}
.quick-icon {
  flex: none;
  width: 38px;
  height: 38px;
  display: grid;
  place-items: center;
  border-radius: 11px;
  background: var(--accent-8, rgba(47, 92, 246, 0.08));
  color: var(--accent);
}
.quick-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.quick-title {
  font-size: 13px;
  font-weight: 650;
}
.quick-desc {
  font-size: 11px;
  color: var(--muted);
}
.quick-arrow {
  margin-left: auto;
  color: var(--muted);
  flex: none;
}
.docs-tip {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 16px 18px;
  border: 1px dashed var(--line);
  border-radius: 14px;
  background: var(--surface);
}
.docs-icon {
  flex: none;
  color: var(--accent);
}
.docs-text {
  flex: 1;
  min-width: 0;
}
.docs-title {
  font-size: 13px;
  font-weight: 650;
}
.docs-desc {
  font-size: 11.5px;
  color: var(--muted);
  margin-top: 2px;
}
@media (max-width: 767px) {
  .quick-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .hero {
    padding: 20px 18px;
  }
}
@media (max-width: 460px) {
  .quick-grid {
    grid-template-columns: 1fr;
  }
  .docs-tip {
    flex-wrap: wrap;
  }
}
</style>
