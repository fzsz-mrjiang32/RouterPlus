<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import LucideIcon from './LucideIcon.vue';
import RulePicker, { type RulePickRow } from './RulePicker.vue';
import { locale, setLocale, t, type Locale } from '../i18n';
import { useAppVersion } from '../composables/useAppVersion';
import { setDragPressMs } from '../composables/useDragPress';
import { fetchConfig, gql } from '../api';
import { useAuthStore } from '../stores/auth';
import { resolveDockHidden, useThemeStore } from '../stores/theme';
import { usePluginsStore } from '../stores/plugins';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const theme = useThemeStore();
const plugins = usePluginsStore();
const { display: appVersion } = useAppVersion();

interface NavItem {
  path: string;
  key: string;
  /** lucide 图标名（见 LucideIcon.vue 的字典） */
  icon: string;
  /** 精确匹配（子页导航时避免父项一直高亮） */
  exact?: boolean;
  /** 是否出现在移动端底栏（与侧栏同源，统一 5 项） */
  dock?: boolean;
}

interface NavGroup {
  key: string;
  items: NavItem[];
}

/**
 * RP++ 导航统一：手机与电脑共用**完全相同**的 5 项、同源数据。
 * 5 项：主页 / 流量 / 规则 / 站点 / 设置。
 * - 过去的「概览」曾只在电脑侧栏出现、手机底栏没有，造成两端导航不一致；
 *   现统一移除侧栏独立「概览」入口，概览内容仍可从主页快捷入口与统计区进入。
 * - 策略编辑器 / 会话归入 boeyu 模块（见 boeyuEnabled 门控），关闭插件后从入口消失。
 * - 端口 / DNS 并入「站点」页 Tab（?tab=ports|dns）。
 * - 会话 / 文件 / IP 身份作为「设置」页内的入口（不再占主导航）。
 * 侧栏可折叠（状态持久化到 localStorage），底栏从同一份 navItems 过滤生成，杜绝两套清单漂移。
 */
const navGroups: NavGroup[] = [
  {
    key: 'nav.groupCore',
    items: [
      { path: '/', key: 'nav.home', icon: 'home', exact: true, dock: true },
      { path: '/traffic', key: 'nav.traffic', icon: 'activity', dock: true },
      { path: '/rules', key: 'nav.rules', icon: 'filter', dock: true },
    ],
  },
  {
    key: 'nav.groupGateway',
    items: [{ path: '/gateway', key: 'nav.gatewaySites', icon: 'globe', exact: true, dock: true }],
  },
  {
    key: 'nav.groupWorkers',
    items: [{ path: '/workers', key: 'rp.workers.title', icon: 'braces', exact: true }],
  },
  {
    key: 'nav.groupSettings',
    items: [{ path: '/settings', key: 'nav.settings', icon: 'settings', exact: true, dock: true }],
  },
];

const navItems = navGroups.flatMap((g) => g.items);
/**
 * 底栏与侧栏同源：筛 dock 标记，永远 5 项。
 * 策略编辑器不在主导航，仍可从「规则」页 ?tab=strategy 进入（boeyu 模块启用时）。
 */
const dockPrimary: NavItem[] = navItems.filter((i) => i.dock);

/** 侧栏折叠状态（持久化，记忆用户选择） */
const SIDEBAR_COLLAPSED_KEY = 'rpplus.sidebarCollapsed';
const sidebarCollapsed = ref(false);
onMounted(() => {
  try {
    sidebarCollapsed.value = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  } catch {
    /* localStorage 不可用时忽略 */
  }
  // RP++：拉插件状态，用于按 boeyu 模块开关门控「策略编辑器 / 会话」入口
  void plugins.loadAndSync();
  // v0.10.4：长按拖拽门限存库（设置-外观 可调）。登录后拉一次灌进全局镜像，
  // 让规则 / 规则组列表按用户设定的手感起手；失败保持默认 120ms，不影响任何功能。
  void fetchConfig()
    .then((c) => setDragPressMs(c.dragPressMs))
    .catch(() => {
      /* 未登录 / 网络异常：沿用默认门限 */
    });
});
function toggleSidebar(): void {
  sidebarCollapsed.value = !sidebarCollapsed.value;
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed.value ? '1' : '0');
  } catch {
    /* 忽略 */
  }
}

const locales: Locale[] = ['zh', 'en'];

/**
 * 导航高亮判定。
 * v0.9.5：支持 `/gateway?tab=ports|dns` 这类带 query 的入口——
 * 按 route.query.tab 精确匹配；无 tab 的 /gateway 只在 query 无 tab 或 tab=sites 时激活，
 * 避免「站点」入口在端口/DNS pane 下也一直高亮。
 */
function isActive(path: string): boolean {
  if (path === '/') return route.path === '/';
  const qIdx = path.indexOf('?');
  const basePath = qIdx >= 0 ? path.slice(0, qIdx) : path;
  const item = navItems.find((i) => i.path === path);
  if (item?.exact && qIdx < 0) {
    if (basePath !== '/gateway') return route.path === basePath;
    // 无 tab 的 /gateway：query 带 tab=ports|dns 时不激活（有各自入口负责）
    const tab = Array.isArray(route.query.tab) ? route.query.tab[0] : route.query.tab;
    return route.path === basePath && (tab === undefined || tab === null || tab === '' || tab === 'sites');
  }
  const pathMatched = route.path === basePath || route.path.startsWith(`${basePath}/`);
  if (!pathMatched) return false;
  if (qIdx < 0) {
    return true;
  }
  // 带 query 的入口：逐键与当前路由比对
  for (const [k, v] of new URLSearchParams(path.slice(qIdx + 1))) {
    const cur = route.query[k];
    const curText = Array.isArray(cur) ? cur[0] : cur;
    if (curText !== v) return false;
  }
  return true;
}

async function onLogout(): Promise<void> {
  await auth.logout();
  await router.push('/login');
}

/* ---------------- 全局规则搜索（v0.10.1）：Ctrl/⌘+K 任意页面唤起 ---------------- */
const pickerOpen = ref(false);

function onGlobalKey(e: KeyboardEvent): void {
  // 输入框/编辑器里不抢键，避免打断正常输入
  const target = e.target as HTMLElement | null;
  const typing =
    !!target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable ||
      !!target.closest('.monaco-editor'));
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    pickerOpen.value = !pickerOpen.value;
    return;
  }
  // 未聚焦输入时按 "/" 也能唤起（GitHub 式习惯）
  if (!typing && e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    pickerOpen.value = true;
  }
}

function onPickRule(row: RulePickRow): void {
  void router.push({ path: '/rules', query: { focus: row.id } });
}

const year = computed(() => new Date().getFullYear());
const dark = computed(() => theme.mode === 'dark');

/* ---------------- RP++ CPU/内存占用（侧栏常驻，5s 轮询） ---------------- */
const resource = ref<{ cpuPercent: number; memPercent: number; memUsedMb: number; memTotalMb: number } | null>(null);
let resourceTimer: number | undefined;
async function loadResource(): Promise<void> {
  try {
    const data = await gql<{
      resourceUsage: { cpuPercent: number; memPercent: number; memUsedMb: number; memTotalMb: number };
    }>(`query { resourceUsage { cpuPercent memPercent memUsedMb memTotalMb } }`);
    resource.value = data.resourceUsage;
  } catch {
    /* 未登录 / 网络异常：不显示，不影响导航 */
  }
}
function cpuBarClass(v: number): string {
  return v >= 80 ? 'hot' : v >= 50 ? 'warm' : '';
}

/* ---------------- 底栏收起：滚动方向 + 手动 ---------------- */
const scrolled = ref(false);
let lastY = 0;

function onScroll(): void {
  const y = window.scrollY;
  const delta = y - lastY;
  if (theme.tabbar === 'auto' && Math.abs(delta) > 6) {
    if (delta > 0 && y > 80) {
      // 向下滚：收起底栏，同时撤销「临时唤出」，否则会一直悬在页面上
      theme.tabbarHidden = true;
      theme.tabbarRevealed = false;
    } else if (delta < 0) {
      theme.tabbarHidden = false;
    }
  }
  scrolled.value = y > 8;
  lastY = y;
}

/* 路由切换：底栏回到默认态（不用 route.path，query 变化同样应复位） */
watch(
  () => route.fullPath,
  () => {
    theme.resetDock();
    // 路由切换时浮层必然已关闭，清掉可能残留的滚动锁
    window.setTimeout(() => {
      syncModal();
      if (!modalOpen.value) clearStaleScrollLock();
    }, 0);
  },
);

onMounted(() => {
  lastY = window.scrollY;
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('keydown', onGlobalKey);
  void loadResource();
  resourceTimer = window.setInterval(() => void loadResource(), 5000);
});
onUnmounted(() => {
  window.removeEventListener('scroll', onScroll);
  window.removeEventListener('keydown', onGlobalKey);
  window.clearInterval(resourceTimer);
});

/**
 * 三态状态机：临时唤出 > float 常显 > hidden 常隐 > auto 跟随滚动。
 * 详见 stores/theme.ts 的 resolveDockHidden（同一逻辑，单测覆盖）。
 */
const dockHidden = computed(() => resolveDockHidden(theme.tabbar, theme.tabbarHidden, theme.tabbarRevealed));

/** 把手 / 底部热区点击：临时唤出，不改变持久化的 tabbar 模式 */
function revealDock(): void {
  theme.revealDock();
}

/** 点底栏导航项后立刻撤销「临时唤出」，避免隐藏模式下滑走后残留 */
function onDockNav(): void {
  theme.tabbarRevealed = false;
}

/* 弹窗打开时收起底栏：否则它会浮在遮罩上方，看起来像两个层级 */
const modalOpen = ref(false);
let observer: MutationObserver | null = null;

/**
 * 判断弹窗节点是否「真的在屏幕上」。
 *
 * 历史 bug：只判断节点存在、不看可见性。Element Plus 的 el-drawer / el-dialog
 * 关闭后 DOM 仍留在 body 里（只是 display:none 或被 v-show 隐藏），于是
 * modalOpen 恒为 true，底栏永远带 is-hidden —— 表现为「无论什么模式都唤不出来」。
 * 这里用 getClientRects() 判真实布局占位，并额外检查外层遮罩是否 display:none。
 */
function isModalVisible(node: Element): boolean {
  const el = node as HTMLElement;
  if (el.getClientRects().length === 0) return false;
  const overlay = el.closest('.el-overlay');
  if (overlay && getComputedStyle(overlay).display === 'none') return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function syncModal(): void {
  const nodes = document.querySelectorAll('.el-overlay-dialog, .el-overlay-message-box, .el-drawer');
  modalOpen.value = Array.from(nodes).some(isModalVisible);
  if (!modalOpen.value) clearStaleScrollLock();
}

/**
 * 解除「幽灵滚动锁」。
 *
 * Element Plus 在弹窗/抽屉打开时给 body 加 `el-popup-parent--hidden`（overflow:hidden），
 * 多个浮层嵌套或路由跳转时偶尔会漏删，表现为「页面再也拉不下去」。
 * 这里在确认没有任何可见浮层后强制清理；只有浮层真的存在时才保留锁定。
 */
function clearStaleScrollLock(): void {
  const body = document.body;
  if (!body.classList.contains('el-popup-parent--hidden')) {
    if (body.style.overflow === 'hidden') body.style.removeProperty('overflow');
    return;
  }
  body.classList.remove('el-popup-parent--hidden');
  body.style.removeProperty('overflow');
  body.style.removeProperty('padding-right');
}
onMounted(() => {
  syncModal();
  observer = new MutationObserver(syncModal);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
});
onUnmounted(() => observer?.disconnect());
</script>

<template>
  <div class="shell" :class="{ 'sidebar-collapsed': sidebarCollapsed }">
    <div class="blobs" aria-hidden="true">
      <div class="blob blob--blue"></div>
      <div class="blob blob--green"></div>
    </div>

    <!-- 桌面侧栏（v0.10.0：可折叠，状态记忆） -->
    <aside class="sidebar" :class="{ 'is-collapsed': sidebarCollapsed }">
      <div class="brand">
        <div class="logo">
          <LucideIcon name="cloud" :size="17" />
        </div>
        <div class="brand-text">
          <div class="brand-name">{{ t('app.name') }}</div>
          <div class="brand-ver mono">{{ appVersion }}</div>
        </div>
        <button
          class="sidebar-collapse"
          type="button"
          :title="sidebarCollapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar')"
          :aria-label="sidebarCollapsed ? t('nav.expandSidebar') : t('nav.collapseSidebar')"
          @click="toggleSidebar"
        >
          <LucideIcon name="menu" :size="15" />
        </button>
      </div>

      <!-- v0.10.1 全局规则搜索：Ctrl/⌘+K 或点这里，输入名称/ID/路径直达某条规则 -->
      <button class="sidebar-search" type="button" :title="t('ruleSearch.trigger')" @click="pickerOpen = true">
        <LucideIcon name="search" :size="14" />
        <span class="sidebar-search-text">{{ t('ruleSearch.trigger') }}</span>
        <kbd class="sidebar-search-kbd">Ctrl K</kbd>
      </button>

      <!-- v0.11.8：侧栏只保留导航按钮，不再显示「核心 / 网关 / 设置」分组标题文本 -->
      <nav class="nav">
        <template v-for="group in navGroups" :key="group.key">
          <RouterLink
            v-for="item in group.items"
            :key="item.path"
            :to="item.path"
            class="nav-item"
            :class="{ active: isActive(item.path) }"
          >
            <LucideIcon :name="item.icon as string" :size="17" />
            <span>{{ t(item.key) }}</span>
          </RouterLink>
        </template>
      </nav>

      <div v-if="resource" class="resource-mini" :title="`CPU ${resource.cpuPercent}% · MEM ${resource.memPercent}% (${resource.memUsedMb}/${resource.memTotalMb} MB)`">
        <div class="resource-mini-row">
          <span class="rm-label">CPU</span>
          <span class="rm-track"><span class="rm-fill" :class="cpuBarClass(resource.cpuPercent)" :style="{ width: `${resource.cpuPercent}%` }"></span></span>
          <span class="rm-val mono">{{ resource.cpuPercent }}%</span>
        </div>
        <div class="resource-mini-row">
          <span class="rm-label">MEM</span>
          <span class="rm-track"><span class="rm-fill" :class="cpuBarClass(resource.memPercent)" :style="{ width: `${resource.memPercent}%` }"></span></span>
          <span class="rm-val mono">{{ resource.memPercent }}%</span>
        </div>
      </div>

      <div class="sidebar-foot">
        <button class="theme-toggle" type="button" @click="theme.toggle()">
          <LucideIcon :name="dark ? 'sun' : 'moon'" :size="15" />
          <span>{{ dark ? t('theme.light') : t('theme.dark') }}</span>
        </button>
        <div class="seg seg--full lang-switch">
          <button
            v-for="l in locales"
            :key="l"
            :class="{ on: locale === l }"
            :title="l === 'zh' ? t('common.langZh') : t('common.langEn')"
            :aria-label="l === 'zh' ? t('common.langZh') : t('common.langEn')"
            @click="setLocale(l)"
          >
            <span class="lang-label">{{ l === 'zh' ? t('common.langZh') : t('common.langEn') }}</span>
            <span class="lang-short">{{ l === 'zh' ? '中' : 'EN' }}</span>
          </button>
        </div>
        <button class="logout" @click="onLogout">{{ t('nav.logout') }}</button>
        <div class="copy mono">© {{ year }} rpplus</div>
      </div>
    </aside>

    <!-- 内容区 -->
    <div class="main">
      <div class="content">
        <RouterView />
      </div>
    </div>

    <!-- 移动端浮动底栏 -->
    <div class="dock-wrap" :class="{ 'is-hidden': dockHidden || modalOpen }">
      <nav class="dock" :class="{ 'is-scrolled': scrolled }" aria-label="primary">
        <RouterLink
          v-for="item in dockPrimary"
          :key="item.path"
          :to="item.path"
          class="dock-item"
          :class="{ active: isActive(item.path) }"
          @click="onDockNav"
        >
          <span class="dock-pill" aria-hidden="true"></span>
          <!-- icon 是 lucide 图标名字符串，必须走 LucideIcon；el-icon 只认组件，
               用 component :is 渲染字符串会静默画不出任何东西（v0.7.0 修复） -->
          <LucideIcon :name="item.icon" :size="19" />
          <span class="dock-label">{{ t(item.key) }}</span>
        </RouterLink>

      </nav>
    </div>

    <!--
      issue #2：窄屏底栏此前是 5 个主导航 + 搜索 + 主题 = 7 个等宽项，
      320–380px 下每项只剩约 40px，标签被压扁、触控区域过小。
      现在底栏固定 5 项（与 nav-ia 契约一致，不做「更多」弹层），
      搜索改成**独立浮标**（不参与底栏宽度分配），主题切换回到「设置 → 外观」。
    -->
    <button
      v-show="!dockHidden && !modalOpen"
      class="dock-search"
      type="button"
      :aria-label="t('ruleSearch.trigger')"
      :title="t('ruleSearch.trigger')"
      @click="pickerOpen = true"
    >
      <LucideIcon name="search" :size="18" />
    </button>

    <RulePicker v-model="pickerOpen" @pick="onPickRule" />

    <!-- 收起状态下的唤出把手（任何模式都可用，不再限定 hidden 模式） -->
    <button
      v-show="dockHidden"
      class="dock-handle"
      type="button"
      :aria-expanded="!dockHidden"
      :aria-label="t('nav.showDock')"
      @click="revealDock"
    >
      <span></span>
    </button>

    <!-- 底部边缘热区兜底：把手被内容 / 弹窗遮挡时，点屏幕最下沿也能唤出 -->
    <div class="dock-hotzone" v-show="dockHidden" aria-hidden="true" @click="revealDock" />
  </div>
</template>

<style scoped>
.shell {
  position: relative;
  z-index: 1;
  min-height: 100vh;
}

/* ---------- 侧栏 ---------- */
.nav-group {
  margin-bottom: 14px;
}
.nav-group-label {
  padding: 0 12px 6px;
  font-size: 10.5px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--muted);
}
.nav-group .nav-item {
  margin-bottom: 2px;
}
.sidebar {
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  width: 232px;
  display: flex;
  flex-direction: column;
  padding: 18px 14px 16px;
  background: var(--surface);
  border-right: 1px solid var(--line);
  z-index: 20;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 6px 18px;
}
.logo {
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 10px;
  display: grid;
  place-items: center;
  color: #fff;
  background: linear-gradient(180deg, #1b2537, #0f172a);
  box-shadow: 0 6px 14px -8px rgba(15, 23, 42, 0.85);
}
.brand-name {
  font-size: 13.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.brand-ver {
  font-size: 10.5px;
  color: var(--muted);
  margin-top: 2px;
}
.nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.nav-item {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 12px;
  border-radius: 11px;
  color: var(--ink-2);
  font-size: 13.5px;
  font-weight: 500;
  transition: background 0.15s ease, color 0.15s ease;
}
.nav-item:hover {
  background: var(--field);
}
.nav-item.active {
  background: var(--accent-8, #eef2ff);
  color: var(--accent);
  font-weight: 600;
}
/* RP++ 资源占用迷你条 */
.resource-mini {
  margin-bottom: 10px;
  padding: 10px 12px;
  border: 1px solid var(--line-soft);
  border-radius: 10px;
  background: var(--field);
}
.resource-mini-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 3px 0;
}
.rm-label {
  flex: 0 0 32px;
  font-size: 10px;
  font-weight: 650;
  color: var(--muted);
}
.rm-track {
  flex: 1;
  height: 5px;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}
.rm-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--ok, #16a34a);
  transition: width 0.4s ease;
}
.rm-fill.warm {
  background: var(--warn, #d97706);
}
.rm-fill.hot {
  background: var(--bad, #dc2626);
}
.rm-val {
  flex: 0 0 38px;
  text-align: right;
  font-size: 10px;
  color: var(--ink-2);
}
.shell.sidebar-collapsed .resource-mini {
  display: none;
}

.sidebar-foot {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 4px 0;
  border-top: 1px solid var(--line-soft);
}
.theme-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 12px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--ink-2);
  border-radius: 10px;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.theme-toggle:hover {
  background: var(--field);
  color: var(--accent);
}
.seg--full {
  display: flex;
  width: 100%;
}
.seg--full > button {
  flex: 1;
}
/* 收起态用短标签「中 / EN」替代完整语言名，完整名保留在 title / aria-label */
.lang-short {
  display: none;
}
.logout {
  appearance: none;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--ink-2);
  height: 34px;
  border-radius: 10px;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.logout:hover {
  background: #fdf3f2;
  border-color: #f0d5d2;
  color: var(--bad);
}
.copy {
  font-size: 10.5px;
  color: #b3bbc8;
  text-align: center;
}

/* ---------- v0.10.0 G1：侧栏折叠 ---------- */
.sidebar-collapse {
  margin-left: auto;
  flex: none;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
  transition: color 0.2s, border-color 0.2s;
}
.sidebar-collapse:hover {
  color: var(--accent, #409eff);
  border-color: var(--accent, #409eff);
}
.shell.sidebar-collapsed .sidebar {
  width: 60px;
  padding-left: 10px;
  padding-right: 10px;
}
.shell.sidebar-collapsed .brand-text,
.shell.sidebar-collapsed .nav-item span,
.shell.sidebar-collapsed .sidebar-foot .theme-toggle span,
.shell.sidebar-collapsed .sidebar-foot .copy,
.shell.sidebar-collapsed .sidebar-foot .logout {
  display: none;
}
.shell.sidebar-collapsed .brand {
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}
.shell.sidebar-collapsed .nav-item {
  justify-content: center;
}
.shell.sidebar-collapsed .sidebar-foot .theme-toggle,
.shell.sidebar-collapsed .sidebar-foot .logout {
  justify-content: center;
  width: 100%;
}
/* 收起态语言切换：40px 内容宽度容不下「中文 / English」，
   去掉 .seg 的多余间距与完整文字标签，只留等宽紧凑的 中 / EN */
.shell.sidebar-collapsed .sidebar-foot .lang-switch {
  gap: 1px;
  padding: 2px;
}
.shell.sidebar-collapsed .sidebar-foot .lang-switch > button {
  min-width: 0;
  height: 28px;
  padding: 0;
  font-size: 10px;
}
.shell.sidebar-collapsed .lang-label {
  display: none;
}
.shell.sidebar-collapsed .lang-short {
  display: inline;
}
.shell.sidebar-collapsed .main {
  margin-left: 60px;
}

/* ---------- 主区域 ---------- */
.main {
  margin-left: 232px;
  min-height: 100vh;
  transition: margin-left 0.2s ease;
}
.content {
  max-width: 1180px;
  margin: 0 auto;
  padding: 28px;
}

/* ---------- 移动端浮动底栏 ---------- */
.dock-wrap {
  display: none;
  position: fixed;
  left: 0;
  right: 0;
  bottom: calc(10px + env(safe-area-inset-bottom));
  z-index: 30;
  padding: 0 10px;
  transition: transform 0.32s cubic-bezier(0.22, 0.61, 0.36, 1), opacity 0.24s ease;
  pointer-events: none;
}
.dock-wrap.is-hidden {
  transform: translateY(calc(100% + 26px));
  opacity: 0;
}
.dock {
  pointer-events: auto;
  margin: 0 auto;
  width: 100%;
  max-width: 560px;
  display: flex;
  align-items: stretch;
  gap: 1px;
  padding: 6px 8px;
  border-radius: 20px;
  border: 1px solid var(--line);
  background: var(--dock-bg, rgba(255, 255, 255, 0.9));
  backdrop-filter: blur(18px) saturate(1.4);
  -webkit-backdrop-filter: blur(18px) saturate(1.4);
  box-shadow:
    0 1px 1px rgba(16, 24, 40, 0.04),
    0 10px 26px -10px rgba(16, 24, 40, 0.28),
    0 26px 60px -30px rgba(16, 24, 40, 0.4);
  transition: box-shadow 0.25s ease, transform 0.25s ease;
}
.dock.is-scrolled {
  box-shadow:
    0 1px 1px rgba(16, 24, 40, 0.05),
    0 14px 34px -12px rgba(16, 24, 40, 0.34),
    0 30px 70px -34px rgba(16, 24, 40, 0.5);
}
.dock-item {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  width: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  height: 44px;
  border-radius: 14px;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-family: inherit;
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  text-decoration: none;
  cursor: pointer;
  transition: color 0.18s ease, background 0.18s ease, transform 0.18s ease;
  -webkit-tap-highlight-color: transparent;
}
.dock-label {
  line-height: 1;
  white-space: nowrap;
  transform: scale(0.94);
}
.dock-item:active {
  transform: scale(0.94);
}
.dock-item:hover {
  color: var(--ink-2);
}
.dock-item.active {
  color: var(--accent);
  background: var(--accent-8, rgba(47, 92, 246, 0.08));
}
.dock-pill {
  position: absolute;
  top: 3px;
  width: 14px;
  height: 3px;
  border-radius: 999px;
  background: currentColor;
  opacity: 0;
  transform: scaleX(0.4);
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.dock-item.active .dock-pill {
  opacity: 1;
  transform: scaleX(1);
}
.dock-sep {
  flex: 0 0 1px;
  align-self: center;
  height: 22px;
  margin: 0 4px;
  background: var(--line);
}
.dock-item--theme {
  color: var(--ink-2);
}

/* 侧栏搜索入口：长得像输入框，实际是按钮（点了开命令面板） */
.sidebar-search {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 12px 10px;
  padding: 0 10px;
  height: 34px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-2, rgba(127, 127, 127, 0.06));
  color: var(--muted);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.2s, color 0.2s;
}
.sidebar-search:hover {
  border-color: var(--accent);
  color: var(--ink-2);
}
.sidebar-search-text {
  flex: 1;
  text-align: left;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.sidebar-search-kbd {
  flex: none;
  padding: 1px 4px;
  border: 1px solid var(--line);
  border-radius: 4px;
  font-family: var(--mono, monospace);
  font-size: 10px;
  opacity: 0.8;
}
.sidebar.is-collapsed .sidebar-search {
  justify-content: center;
  padding: 0;
}
.sidebar.is-collapsed .sidebar-search-text,
.sidebar.is-collapsed .sidebar-search-kbd {
  display: none;
}

/* 收起状态下的唤出把手 */
.dock-handle {
  display: none;
  position: fixed;
  left: 50%;
  bottom: calc(6px + env(safe-area-inset-bottom));
  transform: translateX(-50%);
  width: 54px;
  height: 18px;
  padding: 0;
  border: 0;
  background: transparent;
  z-index: 31;
  cursor: pointer;
}
.dock-handle > span {
  display: block;
  width: 36px;
  height: 4px;
  margin: 7px auto 0;
  border-radius: 999px;
  background: var(--line);
  opacity: 0.9;
}

/* 底部边缘热区：透明，只负责接收点击，防止把手被内容 / 弹窗盖住时彻底无法唤出 */
.dock-hotzone {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  height: 18px;
  z-index: 28;
  background: transparent;
}
/* 桌面端没有底栏，热区会白吃底部点击，直接关掉 */
@media (min-width: 900px) {
  .dock-hotzone {
    display: none;
  }
}

@media (max-width: 899px) {
  .sidebar {
    display: none;
  }
  .main,
  .shell.sidebar-collapsed .main {
    margin-left: 0;
  }
  .content {
    padding: 18px 14px calc(96px + env(safe-area-inset-bottom));
  }
  .dock-wrap {
    display: block;
  }
  .dock-handle {
    display: block;
  }
}

/* 极窄屏：5 项均分，标签不再被压到不可读 */
@media (max-width: 380px) {
  .dock {
    padding: 5px 4px;
    gap: 0;
  }
  .dock-item {
    min-width: 0;
    height: 46px;
  }
  .dock-label {
    font-size: 9.5px;
    letter-spacing: 0;
  }
}

/* 搜索浮标：只在移动端出现，浮在底栏右上方，不占底栏宽度 */
.dock-search {
  display: none;
}
@media (max-width: 899px) {
  .dock-search {
    display: grid;
    place-items: center;
    position: fixed;
    right: 14px;
    bottom: calc(76px + env(safe-area-inset-bottom));
    z-index: 29;
    width: 44px;
    height: 44px;
    border-radius: 50%;
    border: 1px solid var(--line);
    background: var(--dock-bg, rgba(255, 255, 255, 0.92));
    backdrop-filter: blur(14px) saturate(1.3);
    -webkit-backdrop-filter: blur(14px) saturate(1.3);
    color: var(--ink-2);
    box-shadow: 0 8px 22px -12px rgba(16, 24, 40, 0.45);
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .dock-search:active {
    transform: scale(0.94);
  }
}
</style>
