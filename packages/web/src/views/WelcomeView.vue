<script setup lang="ts">
/**
 * RP++ 欢迎主页。
 *
 * - 常用页面快捷入口：按浏览频率（localStorage）排序，点得越多越靠前；
 * - 仓库动态：GitHub 公开 API 拉 Release + Commit，桌面在快捷列表右侧、手机在页面最下方；
 * - 一言问候语：浏览器直接请求 hitokoto，失败回退本地预置，绝不因外网不可达留白；
 * - 第4条：快捷入口不再按 boeyu 模块开关隐藏——功能由模块提供，入口常驻。
 */
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import LucideIcon from '../components/LucideIcon.vue';
import { gql } from '../api';
import { locale, t } from '../i18n';
import { usePageFrequency } from '../composables/usePageFrequency';
import { useRepoActivity, type RepoActivityItem } from '../composables/useRepoActivity';
import { formatTime } from '../utils/time';

interface QuickLink {
  path: string;
  icon: string;
  titleKey: string;
  descKey: string;
}

const { bump, sortByFrequency, totalVisits } = usePageFrequency();
const { items: repoItems, loading: repoLoading, error: repoError, repoUrl } = useRepoActivity();

/**
 * 快捷入口与主导航同口径（7 项目录 + 页内 Tab 直达）：
 * 这里不再写 `/rules`、`/workers` 这类旧地址——虽然 redirect 仍然有效，
 * 但每次点都多一跳，且入口名会与「路由」页的六个 Tab 说法不一致。
 */
const quickLinks: QuickLink[] = [
  { path: '/overview', icon: 'layout-dashboard', titleKey: 'nav.overview', descKey: 'welcome.descOverview' },
  { path: '/traffic', icon: 'activity', titleKey: 'nav.traffic', descKey: 'welcome.descTraffic' },
  { path: '/routing', icon: 'route', titleKey: 'nav.routing', descKey: 'welcome.descRouting' },
  { path: '/sessions', icon: 'users', titleKey: 'nav.sessions', descKey: 'welcome.descSessions' },
  { path: '/gateway', icon: 'globe', titleKey: 'nav.gatewaySites', descKey: 'welcome.descGateway' },
  { path: '/routing?tab=strategy', icon: 'file-code', titleKey: 'nav.strategy', descKey: 'welcome.descStrategy' },
  { path: '/routing?tab=workers', icon: 'braces', titleKey: 'rp.workers.title', descKey: 'rp.workers.subtitle' },
  { path: '/more', icon: 'layers', titleKey: 'nav.more', descKey: 'welcome.descMore' },
];

/** 第4条：入口全部常驻，仅按浏览频率排序 */
const visibleLinks = computed(() => sortByFrequency(quickLinks));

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

/** 一言：加载中 / 成功文本 / 失败回退 */
const hitokoto = ref<string>('');
const hitokotoFromApi = ref(false);
const loading = ref(true);

function fallbackQuote(): string {
  const list = FALLBACKS[locale.value === 'en' ? 'en' : 'zh'];
  return list[Math.floor(Math.random() * list.length)] ?? list[0];
}

onMounted(() => {
  void loadGlance();
});

onMounted(async () => {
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

function onVisit(link: QuickLink): void {
  bump(link.path);
}

/* ---------------- 运行概览（利用左栏被右栏撑出来的空白） ---------------- */

interface Glance {
  total: number;
  blocked: number;
  errorRate: number | null;
  errorRateReady: boolean;
  tier: string;
  engineRunning: boolean;
}

const glance = ref<Glance | null>(null);
const glanceLoading = ref(true);
const glanceFailed = ref(false);

/**
 * 一次批量查询拿齐概览所需的全部数字。
 *
 * 只用最小字段集：主页是「一眼看健康度」的入口，不需要 series / topPaths
 * 这些为图表准备的重字段（概览页自己会查完整 stats）。
 * 失败静默降级为占位（主页不能因为统计接口异常就报错，那是概览页的职责）。
 */
async function loadGlance(): Promise<void> {
  glanceLoading.value = true;
  try {
    const data = await gql<{
      stats: {
        total: number;
        errorRate: number | null;
        errorRateReady: boolean;
        statusBuckets: { sBlocked: number };
      };
      engineStatus: { activeTier: string | null; tier: string | null; processRunning: boolean };
    }>(`query WelcomeGlance {
      stats(range: 24) { total errorRate errorRateReady statusBuckets { sBlocked } }
      engineStatus { activeTier tier processRunning }
    }`);
    const tier = data.engineStatus?.activeTier || data.engineStatus?.tier || 'nest';
    glance.value = {
      total: data.stats?.total ?? 0,
      blocked: data.stats?.statusBuckets?.sBlocked ?? 0,
      errorRate: typeof data.stats?.errorRate === 'number' ? data.stats.errorRate : null,
      errorRateReady: Boolean(data.stats?.errorRateReady),
      tier,
      engineRunning: Boolean(data.engineStatus?.processRunning),
    };
  } catch {
    glanceFailed.value = true;
  } finally {
    glanceLoading.value = false;
  }
}

/** 数据面名称：nest 稳定内核 / Rust 档位（engine 进程未跑时如实标注） */
const dataPlaneLabel = computed(() => {
  const g = glance.value;
  if (!g) return '—';
  if (g.tier === 'nest') return t('welcome.planeNest');
  const name = g.tier.replace(/^rust-/, 'Rust ');
  return g.engineRunning ? name : `${name} · ${t('welcome.planeDown')}`;
});

const errorRateLabel = computed(() => {
  const g = glance.value;
  if (!g) return '—';
  if (!g.errorRateReady || g.errorRate === null) return t('dashboard.insufficientSamples');
  return `${g.errorRate.toFixed(g.errorRate < 10 ? 1 : 0)}%`;
});

const errorRateTone = computed(() => {
  const g = glance.value;
  if (!g || !g.errorRateReady || g.errorRate === null) return 'flat';
  return g.errorRate > 5 ? 'bad' : 'ok';
});

function activityTime(item: RepoActivityItem): string {
  return item.at ? formatTime(item.at) : '';
}

const greeting = computed(() => t('welcome.greeting'));
</script>

<template>
  <div class="welcome">
    <section class="hero">
      <div class="hero-copy">
        <div class="hero-badge mono">RP++</div>
        <h1>{{ greeting }}</h1>
        <p class="hero-sub">{{ t('welcome.subtitle') }}</p>
        <blockquote class="quote" :class="{ 'quote--api': hitokotoFromApi }">
          <LucideIcon name="quote" :size="14" />
          <span>{{ loading ? t('welcome.quoteLoading') : hitokoto }}</span>
        </blockquote>
      </div>
      <!-- 第7条：hero-sub 旁增加链路插画（纯内联 SVG，无外部资源依赖） -->
      <div class="hero-art" aria-hidden="true">
        <svg viewBox="0 0 300 180" role="img">
          <defs>
            <linearGradient id="heroLine" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stop-color="var(--accent)" stop-opacity="0.25" />
              <stop offset="0.5" stop-color="var(--accent)" stop-opacity="0.95" />
              <stop offset="1" stop-color="var(--accent)" stop-opacity="0.25" />
            </linearGradient>
          </defs>
          <g class="hero-art-grid">
            <line x1="20" y1="90" x2="280" y2="90" stroke="url(#heroLine)" stroke-width="2" />
            <circle cx="52" cy="90" r="20" />
            <circle cx="150" cy="90" r="26" />
            <circle cx="248" cy="90" r="20" />
            <path d="M52 90 L150 90 L248 90" fill="none" stroke="url(#heroLine)" stroke-width="2" />
            <circle class="hero-art-pulse" cx="52" cy="90" r="4" />
            <circle class="hero-art-pulse delay" cx="150" cy="90" r="4" />
            <rect x="42" y="80" width="20" height="20" rx="5" />
            <rect x="138" y="78" width="24" height="24" rx="6" />
            <rect x="238" y="80" width="20" height="20" rx="5" />
          </g>
          <g class="hero-art-label">
            <text x="52" y="132">Client</text>
            <text x="150" y="138">RouterPlus</text>
            <text x="248" y="132">Origin</text>
          </g>
        </svg>
      </div>
    </section>

    <div class="main-grid">
      <section class="section quick-section">
        <div class="section-head">
          <h2 class="section-title">{{ t('rp.frequentTitle') }}</h2>
          <span v-if="totalVisits > 0" class="visit-count mono">{{ totalVisits }}</span>
        </div>
        <p class="section-hint">{{ t('rp.frequentHint') }}</p>
        <div class="quick-grid">
          <RouterLink
            v-for="link in visibleLinks"
            :key="link.path"
            :to="link.path"
            class="quick-card"
            @click="onVisit(link)"
          >
            <span class="quick-icon"><LucideIcon :name="link.icon" :size="18" /></span>
            <span class="quick-text">
              <span class="quick-title">{{ t(link.titleKey) }}</span>
              <span class="quick-desc">{{ t(link.descKey) }}</span>
            </span>
            <LucideIcon name="chevron-right" :size="15" class="quick-arrow" />
          </RouterLink>
        </div>

        <div class="docs-tip">
          <span class="docs-icon"><LucideIcon name="book-open" :size="18" /></span>
          <div class="docs-text">
            <div class="docs-title">{{ t('welcome.docsTitle') }}</div>
            <div class="docs-desc">{{ t('welcome.docsDesc') }}</div>
          </div>
          <RouterLink to="/settings?section=docs" class="btn btn--sm">{{ t('welcome.docsOpen') }}</RouterLink>
        </div>

        <!-- 运行概览：填满右栏仓库动态撑出来的高度，进主页即可判断「现在健康吗」 -->
        <div class="glance">
          <div class="section-head">
            <h2 class="section-title">{{ t('welcome.glanceTitle') }}</h2>
            <RouterLink to="/overview" class="glance-more">{{ t('welcome.glanceMore') }}</RouterLink>
          </div>
          <p class="section-hint">{{ t('welcome.glanceHint') }}</p>

          <div v-if="glanceLoading" class="glance-list">
            <div v-for="i in 4" :key="i" class="glance-item glance-item--skeleton">
              <span class="glance-text">
                <span class="glance-label">{{ t('common.loading') }}</span>
              </span>
              <span class="glance-value mono">—</span>
            </div>
          </div>
          <div v-else-if="glanceFailed" class="glance-failed">{{ t('welcome.glanceFailed') }}</div>
          <div v-else class="glance-list">
            <RouterLink to="/traffic" class="glance-item">
              <span class="glance-text">
                <span class="glance-label">{{ t('welcome.glanceRequests') }}</span>
                <span class="glance-foot">{{ t('welcome.glanceRange') }}</span>
              </span>
              <span class="glance-value mono">{{ glance?.total ?? 0 }}</span>
            </RouterLink>
            <RouterLink to="/traffic?status=999" class="glance-item">
              <span class="glance-text">
                <span class="glance-label">{{ t('welcome.glanceBlocked') }}</span>
                <span class="glance-foot">{{ t('welcome.glanceBlockedFoot') }}</span>
              </span>
              <span class="glance-value mono" :class="{ 'glance-value--warn': (glance?.blocked ?? 0) > 0 }">
                {{ glance?.blocked ?? 0 }}
              </span>
            </RouterLink>
            <RouterLink to="/traffic?status=5xx" class="glance-item">
              <span class="glance-text">
                <span class="glance-label">{{ t('welcome.glanceErrorRate') }}</span>
                <span class="glance-foot">{{ t('welcome.glanceErrorFoot') }}</span>
              </span>
              <span class="glance-value mono" :class="`glance-value--${errorRateTone}`">{{ errorRateLabel }}</span>
            </RouterLink>
            <RouterLink to="/settings?section=network" class="glance-item">
              <span class="glance-text">
                <span class="glance-label">{{ t('welcome.glanceDataPlane') }}</span>
                <span class="glance-foot">{{ t('welcome.glanceDataPlaneFoot') }}</span>
              </span>
              <span class="glance-value glance-value--text">{{ dataPlaneLabel }}</span>
            </RouterLink>
          </div>
        </div>
      </section>

      <!-- 仓库动态：桌面在右列，手机通过 CSS 移到底部 -->
      <aside class="repo-section">
        <div class="section-head">
          <h2 class="section-title">{{ t('rp.repoTitle') }}</h2>
          <LucideIcon name="arrow-right-left" :size="14" class="repo-head-icon" />
        </div>
        <p class="section-hint">{{ t('rp.repoHint') }}</p>

        <div v-if="repoLoading" class="repo-loading mono">{{ t('rp.repoLoading') }}</div>
        <div v-else-if="repoError || repoItems.length === 0" class="repo-empty">{{ t('rp.repoEmpty') }}</div>
        <ul v-else class="repo-list">
          <li v-for="(item, i) in repoItems" :key="`${item.kind}-${i}`" class="repo-item">
            <span class="repo-badge" :class="item.kind === 'release' ? 'repo-badge--release' : 'repo-badge--commit'">
              <LucideIcon :name="item.kind === 'release' ? 'braces' : 'layers'" :size="13" />
            </span>
            <div class="repo-body">
              <div class="repo-item-head">
                <span class="repo-kind mono">{{ item.kind === 'release' ? t('rp.repoRelease') : t('rp.repoCommit') }}</span>
                <span v-if="item.kind === 'release'" class="repo-tag mono">{{ item.tag }}</span>
                <span v-else class="repo-sha mono">{{ item.sha }}</span>
                <span v-if="activityTime(item)" class="repo-time mono">{{ activityTime(item) }}</span>
              </div>
              <a class="repo-title" :href="item.url" target="_blank" rel="noopener noreferrer">{{ item.title }}</a>
              <p v-if="item.body" class="repo-desc">{{ item.body }}</p>
            </div>
          </li>
        </ul>
        <a class="btn btn--sm repo-view" :href="repoUrl" target="_blank" rel="noopener noreferrer">{{ t('rp.repoViewAll') }}</a>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.welcome {
  display: flex;
  flex-direction: column;
  gap: var(--sp-6);
}
.hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-6);
  padding: var(--sp-6) var(--sp-7);
  border-radius: var(--radius-tile);
  border: 1px solid var(--line);
  background:
    radial-gradient(120% 120% at 100% 0%, var(--accent-8, rgba(47, 92, 246, 0.1)) 0%, transparent 60%),
    var(--surface);
  box-shadow: var(--shadow-soft);
}
.hero-copy {
  flex: 1;
  min-width: 0;
}
.hero-art {
  flex: none;
  width: clamp(200px, 30%, 300px);
}
.hero-art svg {
  width: 100%;
  height: auto;
  display: block;
}
.hero-art-grid circle,
.hero-art-grid rect {
  fill: var(--surface);
  stroke: var(--accent);
  stroke-width: 1.5;
}
.hero-art-grid rect {
  fill: var(--accent-8, rgba(47, 92, 246, 0.1));
}
.hero-art-pulse {
  fill: var(--accent) !important;
  stroke: none !important;
  animation: heroFlow 2.4s ease-in-out infinite;
}
.hero-art-pulse.delay {
  animation-delay: 1.2s;
}
@keyframes heroFlow {
  0%, 100% { opacity: 0.25; }
  50% { opacity: 1; }
}
.hero-art-label text {
  fill: var(--muted);
  font-size: var(--text-xs);
  font-family: var(--font-mono, monospace);
  text-anchor: middle;
}
.hero-badge {
  display: inline-block;
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--accent);
  padding: 3px var(--sp-2);
  border: 1px solid var(--accent-8, rgba(47, 92, 246, 0.18));
  border-radius: 999px;
}
.hero h1 {
  margin: 14px 0 6px;
  font-size: clamp(var(--text-2xl), 3.4vw, var(--text-huge));
  letter-spacing: -0.02em;
}
.hero-sub {
  margin: 0;
  font-size: var(--text-md);
  color: var(--muted);
  line-height: 1.7;
}
.quote {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin: 18px 0 0;
  padding: var(--sp-3) var(--sp-4);
  border-left: 3px solid var(--line);
  border-radius: 0 var(--ctl-radius) var(--ctl-radius) 0;
  background: var(--field);
  font-size: var(--text-sm);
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

/* RP++：桌面两列——快捷入口在左、仓库动态在右 */
.main-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.9fr) minmax(300px, 1fr);
  gap: var(--sp-5);
  /* v2.0.0-a8：改为顶部对齐——此前 stretch 会让内容较少的左栏被右栏撑高，
   * 底部留出一大片空白（用户反馈「空间利用不起来」）。现在左栏按自身内容收尾，
   * 需要「填满」的位置交给概览块自己吸收，而不是把整栏拉长。 */
  align-items: start;
}
/* v2.0.0-a14 对齐修复：左栏 padding 此前硬编码 18px，右栏仓库动态是
   var(--sp-4) var(--sp-5)=16px 20px，两栏并排时内容左边缘/上边缘对不齐。
   统一用同一组令牌，两栏成为真正对齐的一对。 */
.quick-section {
  display: flex;
  flex-direction: column;
  padding: var(--sp-4) var(--sp-5);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  background: var(--surface);
  box-shadow: var(--shadow-soft);
}
.section-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.section-title {
  font-size: var(--text-md);
  margin: 0;
}
.visit-count {
  font-size: var(--text-2xs);
  color: var(--muted);
  background: var(--field);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 1px var(--sp-2);
}
.section-hint {
  margin: 6px 0 12px;
  font-size: var(--text-xs);
  color: var(--muted);
}
.quick-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
}
.quick-card {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-4);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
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
  border-radius: var(--ctl-radius);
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
  font-size: var(--text-md);
  font-weight: 650;
}
.quick-desc {
  font-size: var(--text-xs);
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
  gap: var(--sp-4);
  margin-top: 16px;
  padding: var(--sp-4) var(--sp-5);
  border: 1px dashed var(--line);
  border-radius: var(--radius-panel);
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
  font-size: var(--text-md);
  font-weight: 650;
}
.docs-desc {
  font-size: var(--text-xs);
  color: var(--muted);
  margin-top: 2px;
}

/* 运行概览：吸收左栏被右栏撑出的剩余高度（flex:1 让它自己长大，不留白） */
.glance {
  display: flex;
  flex-direction: column;
  margin-top: 16px;
  padding: var(--sp-4) var(--sp-5);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  background: var(--surface);
}
.glance-more {
  margin-left: auto;
  font-size: var(--text-xs);
  color: var(--accent);
  text-decoration: none;
  white-space: nowrap;
}
.glance-more:hover {
  text-decoration: underline;
}
/* 竖排清单：每行自适应拉伸并垂直居中，右栏再高也不会变成「空方块」 */
.glance-list {
  display: flex;
  flex-direction: column;
  margin-top: 2px;
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  overflow: hidden;
}
.glance-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-4);
  min-height: 58px;
  color: var(--ink);
  text-decoration: none;
  border-bottom: 1px solid var(--line);
  transition: background 0.16s ease;
}
.glance-item:last-child {
  border-bottom: none;
}
.glance-item:hover {
  background: var(--field);
}
.glance-item--skeleton {
  opacity: 0.55;
}
.glance-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.glance-label {
  font-size: var(--text-sm);
  font-weight: 600;
}
.glance-value {
  flex: none;
  font-size: var(--text-xl);
  font-weight: 650;
  line-height: 1.2;
  letter-spacing: -0.01em;
}
.glance-value--ok {
  color: var(--ok, var(--accent));
}
.glance-value--bad {
  color: var(--bad);
}
.glance-value--warn {
  color: var(--warn);
}
.glance-value--flat {
  color: var(--muted);
}
.glance-foot {
  font-size: var(--text-2xs);
  color: var(--muted);
}
.glance-value--text {
  font-size: var(--text-md);
  font-weight: 600;
  text-align: right;
}
.glance-failed {
  flex: 1;
  display: grid;
  place-items: center;
  padding: var(--sp-5);
  font-size: var(--text-sm);
  color: var(--muted);
}

/* 仓库动态卡 */
.repo-section {
  display: flex;
  flex-direction: column;
  padding: var(--sp-4) var(--sp-5);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  background: var(--surface);
  box-shadow: var(--shadow-soft);
}
.repo-head-icon {
  color: var(--muted);
}
.repo-loading,
.repo-empty {
  font-size: var(--text-xs);
  color: var(--muted);
  padding: var(--sp-4) 2px;
}
.repo-list {
  list-style: none;
  margin: 0 0 12px;
  padding: 0 var(--sp-1) 0 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  /* 桌面：限高滚动。不限高时这一列会被提交记录无限撑长，
   * 相邻的左栏就只剩一片空白（v2.0.0-a8 修正）。默认只取前 20 条。 */
  flex: 1 1 auto;
  min-height: 0;
  max-height: 560px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.repo-list::-webkit-scrollbar {
  width: 6px;
}
.repo-list::-webkit-scrollbar-thumb {
  background: var(--line);
  border-radius: 999px;
}
.repo-item {
  display: flex;
  gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-2);
  border-bottom: 1px solid var(--line-soft);
}
.repo-item:last-child {
  border-bottom: 0;
}
.repo-badge {
  flex: none;
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: var(--ctl-radius-sm);
  background: var(--field);
  color: var(--muted);
}
.repo-badge--release {
  color: var(--accent);
  background: var(--accent-8, rgba(47, 92, 246, 0.08));
}
.repo-body {
  min-width: 0;
  flex: 1;
}
.repo-item-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  font-size: var(--text-2xs);
  color: var(--muted);
}
.repo-kind {
  color: var(--ink-2);
  font-weight: 650;
}
.repo-tag,
.repo-sha {
  color: var(--accent);
}
.repo-time {
  margin-left: auto;
  opacity: 0.8;
}
.repo-title {
  display: block;
  margin-top: 3px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink);
  text-decoration: none;
  line-height: 1.45;
}
.repo-title:hover {
  color: var(--accent);
}
/* 提交说明最多两行：一条长描述会把整列撑高、把后续条目挤出可视区 */
.repo-desc {
  margin: 4px 0 0;
  font-size: var(--text-xs);
  color: var(--muted);
  line-height: 1.55;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.repo-view {
  width: 100%;
  justify-content: center;
}

@media (max-width: 1020px) {
  .main-grid {
    grid-template-columns: 1fr;
  }
  /* 手机：单列后仓库动态自然位于页面最下面；恢复限高滚动 */
  .repo-list {
    flex: none;
    max-height: 460px;
  }
  .quick-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  /* 单列后概览不需要再「吸收剩余高度」，行高回到自然值 */
  .glance {
    flex: none;
  }
  .glance-list {
    flex: none;
  }
  .glance-item {
    flex: none;
    min-height: 52px;
  }
}
/* v2.0.0-a5：手机端排版优化——此前 hero 图文并排、卡片 padding 过大、区块间距过宽，
 * 在窄屏上显得拥挤。这里分层收紧：先在小平板/大屏手机(<=640)收敛，再在手机(<=460)单列。 */
@media (max-width: 640px) {
  .welcome {
    gap: var(--sp-4);
  }
  .hero {
    padding: var(--sp-5) var(--sp-4);
  }
  /* hero 图文改上下排列，装饰图收窄并降透明度，给文案让位 */
  .hero-copy {
    flex-basis: 100%;
  }
  .hero-art {
    width: 100%;
    max-width: 220px;
    margin: 0 auto;
    opacity: 0.75;
  }
  .hero h1 {
    font-size: clamp(var(--text-xl), 6vw, var(--text-2xl));
  }
  .hero-sub {
    font-size: var(--text-sm);
  }
  .quick-section,
  .repo-section {
    padding: var(--sp-4);
  }
  .quick-grid {
    gap: var(--sp-3);
  }
}

@media (max-width: 460px) {
  .welcome {
    gap: var(--sp-4);
  }
  .hero {
    align-items: flex-start;
    padding: var(--sp-4) var(--sp-4);
    border-radius: var(--radius-panel);
  }
  /* 手机隐藏装饰图，彻底消除拥挤 */
  .hero-art {
    display: none;
  }
  .hero h1 {
    margin: 10px 0 4px;
    font-size: var(--text-2xl);
  }
  .quote {
    margin-top: 12px;
    padding: var(--sp-2) var(--sp-3);
    font-size: var(--text-sm);
  }
  .quick-grid {
    grid-template-columns: 1fr;
    gap: var(--sp-2);
  }
  .quick-card {
    padding: var(--sp-3) var(--sp-4);
    gap: var(--sp-3);
  }
  .quick-icon {
    width: 34px;
    height: 34px;
  }
  .section-hint {
    margin: 4px 0 10px;
  }
  .docs-tip {
    flex-wrap: wrap;
    gap: var(--sp-2);
    margin-top: 12px;
    padding: var(--sp-3) var(--sp-4);
  }
  .quick-section,
  .repo-section {
    padding: var(--sp-3);
    border-radius: var(--radius-panel);
  }
  .repo-item {
    padding: var(--sp-2) 2px;
    gap: var(--sp-2);
  }
  .repo-title {
    font-size: var(--text-sm);
  }
  .repo-desc {
    font-size: var(--text-2xs);
  }
}
</style>
