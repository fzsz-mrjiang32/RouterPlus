<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import LucideIcon from './LucideIcon.vue';
import CommandPalette from './CommandPalette.vue';
import { locale, setLocale, t, type Locale } from '../i18n';
import { useAppVersion } from '../composables/useAppVersion';
import { setDragPressMs } from '../composables/useDragPress';
import { applyUiDensity } from '../composables/useUiDensity';
import { fetchConfig, gql } from '../api';
import { useAuthStore } from '../stores/auth';
import { resolveDockHidden, useThemeStore } from '../stores/theme';
import { usePluginsStore } from '../stores/plugins';
import { MODAL_OBSERVER_INIT } from '../utils/modal-observer';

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
 * RP++ 导航统一：手机与电脑共用**完全相同**的 6 项、同源数据。
 *
 * 6 项：主页 / 概览 / 流量 / 站点与路由 / 更多功能 / 设置。
 * v2.0.0-a14：「站点」与「路由」合并为单一「站点与路由」入口
 * （站点接入与请求处理是同一条排查链路，不再来回跳）。
 *
 * v1.0.1 导航重构：
 * - 「规则」升级为「路由」：规则 / 规则组 / WAF / 策略 / Workers / Pages 六个 Tab
 *   平铺在同一页（请求处理链路本来就相邻，拆成两个导航项要来回跳）；
 * - Workers 不再单独占导航项，并入「路由」页；
 * - 新增「更多功能」：文件管理 / 会话 / IP 身份 / 插件 / 统计 / 日志 / 关于 / 文档，
 *   以及原先挂在设置页顶部的三个快捷链接——设置页只留配置项；
 * - 「概览」重新进入主导航（此前只在主页快捷入口里，入口形同消失），桌面侧栏与手机底栏同步可见。
 *
 * 侧栏可折叠（状态持久化到 localStorage），底栏从同一份 navItems 过滤生成，
 * 杜绝「侧栏有、底栏没有」这类两套清单漂移。
 */
const navGroups: NavGroup[] = [
  {
    key: 'nav.groupCore',
    items: [
      { path: '/', key: 'nav.home', icon: 'home', exact: true, dock: true },
      { path: '/overview', key: 'nav.overview', icon: 'layout-dashboard', dock: true },
      { path: '/traffic', key: 'nav.traffic', icon: 'activity', dock: true },
      // 站点与路由：站点接入 + 请求处理合并（原「路由」「站点」两个入口）
      { path: '/site-routing', key: 'nav.siteRouting', icon: 'route', dock: true },
    ],
  },
  {
    key: 'nav.groupMore',
    items: [{ path: '/more', key: 'nav.more', icon: 'layers', exact: true, dock: true }],
  },
  {
    key: 'nav.groupSettings',
    items: [{ path: '/settings', key: 'nav.settings', icon: 'settings', exact: true, dock: true }],
  },
];

const navItems = navGroups.flatMap((g) => g.items);
/** 底栏与侧栏同源：筛 dock 标记，当前 6 项（侧栏与底栏完全一致） */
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
  // 第4条：拉插件状态用于插件页展示；入口不再按模块开关隐藏
  void plugins.load();
  // v0.10.4：长按拖拽门限存库（设置-外观 可调）。登录后拉一次灌进全局镜像，
  // 让规则 / 规则组列表按用户设定的手感起手；失败保持默认 120ms，不影响任何功能。
  void fetchConfig()
    .then((c) => {
      setDragPressMs(c.dragPressMs);
      // 控件尺寸：拿到配置后立刻应用到 <html data-density>，全站按钮/输入框随之对齐
      applyUiDensity(c.uiDensity);
    })
    .catch(() => {
      /* 未登录 / 网络异常：沿用默认门限与默认尺寸 */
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

/* ---------------- 全站搜索（v1.0.1）：Ctrl/⌘+K 或 / 任意页面唤起 ---------------- */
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

const year = computed(() => new Date().getFullYear());
const dark = computed(() => theme.mode === 'dark');

/* ---------------- RP++ CPU/内存占用（侧栏常驻） ----------------
 *
 * 轮询策略（v1.0.1 性能修复）：原来是「挂载即起 5s 定时器，永不停止」——
 * 手机端侧栏根本是 display:none（资源条看不见），却依然每 5s 发一次 GraphQL；
 * 标签页切到后台也照发。两个都白烧 CPU 与电量。
 *
 * 现在：只在「桌面宽度（侧栏可见）+ 页面在前台」时轮询，间隔放宽到 10s
 * （CPU 占用本身就是采样值，5s 与 10s 的观感差异可以忽略）。
 */
const resource = ref<{ cpuPercent: number; memPercent: number; memUsedMb: number; memTotalMb: number } | null>(null);
let resourceTimer: number | undefined;
/** 侧栏在 <900px 时隐藏（见样式），窄屏没必要轮询看不见的数据 */
const wideQuery = window.matchMedia('(min-width: 900px)');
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

/**
 * 启停资源轮询。三个条件同时满足才跑：
 * 1. 桌面宽度（侧栏资源条可见）；
 * 2. 页面在前台（后台标签页不消耗请求）；
 * 3. 组件仍挂载（卸载时 stop）。
 */
function startResourcePolling(): void {
  stopResourcePolling();
  if (!wideQuery.matches) return;
  if (document.visibilityState === 'hidden') return;
  void loadResource();
  resourceTimer = window.setInterval(() => void loadResource(), 10_000);
}

function stopResourcePolling(): void {
  if (resourceTimer) window.clearInterval(resourceTimer);
  resourceTimer = undefined;
}

/** 切到后台立即停、回到前台立即补一次（用户看到的数字要新） */
function onVisibilityChange(): void {
  if (document.visibilityState === 'hidden') stopResourcePolling();
  else startResourcePolling();
}

onMounted(() => {
  lastY = window.scrollY;
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('keydown', onGlobalKey);
  document.addEventListener('visibilitychange', onVisibilityChange);
  wideQuery.addEventListener('change', startResourcePolling);
  startResourcePolling();
});
onUnmounted(() => {
  window.removeEventListener('scroll', onScroll);
  window.removeEventListener('keydown', onGlobalKey);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  wideQuery.removeEventListener('change', startResourcePolling);
  stopResourcePolling();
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

/**
 * 重新判定「是否有浮层在屏幕上」。
 *
 * ⚠️ 性能约束（v1.0.1 修复）：这个函数会调用 getClientRects / getComputedStyle，
 * 两者都会**强制同步布局**。所以它绝不能挂在每次 DOM 变动上——必须经 rAF 合并，
 * 一帧最多跑一次。详见下方 observer 的注册参数。
 */
function syncModal(): void {
  const nodes = document.querySelectorAll('.el-overlay-dialog, .el-overlay-message-box, .el-drawer');
  modalOpen.value = Array.from(nodes).some(isModalVisible);
  if (!modalOpen.value) clearStaleScrollLock();
}

/** rAF 合并：MutationObserver 一帧可能回调几十次，实际只需要算一次 */
let modalRaf = 0;
function scheduleSyncModal(): void {
  if (modalRaf) return;
  modalRaf = window.requestAnimationFrame(() => {
    modalRaf = 0;
    syncModal();
  });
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
  observer = new MutationObserver(scheduleSyncModal);
  /**
   * 观察范围（v1.0.1 性能修复）。
   *
   * 旧实现监听 `document.body` 的 `childList + subtree + attributes(style/class)`：
   * 页面上任何一次 class 切换（hover 高亮、表格行选中、图表重绘、流量页每秒刷新）
   * 都会触发回调，而回调里紧接着做 querySelectorAll + getComputedStyle ——
   * 等于「每次交互强制一次同步布局」，在低端设备和流量页上直接表现为拖动卡顿。
   *
   * 现在只观察两件真正相关的事：
   * 1. body 自身的 class —— Element Plus 打开浮层时加 `el-popup-parent--hidden`；
   * 2. body 的**直接子节点**（浮层容器插在 body 下），不递归进子树。
   * 再叠加 rAF 合并，一帧最多判定一次。
   *
   * v2.0.0-a4 修正：旧代码对 body 调了两次 observe()——DOM 规范里同一 target 的后一次
   * observe 会**覆盖**前一次 options，导致 attributes 监听实际丢失。合并为一次调用，
   * 配置集中在 utils/modal-observer.ts（单测钉住「不监听 subtree」等不变量）。
   */
  observer.observe(document.body, MODAL_OBSERVER_INIT);
});
onUnmounted(() => {
  observer?.disconnect();
  if (modalRaf) window.cancelAnimationFrame(modalRaf);
});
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

      <!-- v1.0.1 全站搜索：Ctrl/⌘+K 或点这里，搜页面 / 规则 / Workers / Pages / 站点 / 文件 / 用户 / 插件资源 -->
      <button class="sidebar-search" type="button" :title="t('search.trigger')" @click="pickerOpen = true">
        <LucideIcon name="search" :size="14" />
        <span class="sidebar-search-text">{{ t('search.trigger') }}</span>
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
      窄屏底栏 7 项（主页/概览/流量/路由/站点/更多/设置），与侧栏同源。
      搜索不参与底栏宽度分配：改成**独立浮标**浮在底栏右上方，
      主题切换回到「设置 → 外观」。7 项下极窄屏(≤380px)会进一步收紧字号与图标。
    -->
    <button
      v-show="!dockHidden && !modalOpen"
      class="dock-search"
      type="button"
      :aria-label="t('search.trigger')"
      :title="t('search.trigger')"
      @click="pickerOpen = true"
    >
      <LucideIcon name="search" :size="18" />
    </button>

    <CommandPalette v-model="pickerOpen" />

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
  padding: 0 var(--sp-3) var(--sp-2);
  font-size: var(--text-2xs);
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
  padding: var(--sp-5) var(--sp-4) var(--sp-4);
  background: var(--surface);
  border-right: 1px solid var(--line);
  z-index: 20;
}
.brand {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-1) var(--sp-2) var(--sp-5);
}
.logo {
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: var(--ctl-radius);
  display: grid;
  place-items: center;
  color: #fff;
  background: linear-gradient(180deg, #1b2537, #0f172a);
  box-shadow: 0 6px 14px -8px rgba(15, 23, 42, 0.85);
}
.brand-name {
  font-size: var(--text-md);
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.brand-ver {
  font-size: var(--text-2xs);
  color: var(--muted);
  margin-top: 2px;
}
.nav {
  display: flex;
  flex-direction: column;
  gap: var(--sp-1);
}
.nav-item {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  height: 40px;
  padding: 0 var(--sp-3);
  border-radius: var(--ctl-radius);
  color: var(--ink-2);
  font-size: var(--text-md);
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
  padding: var(--sp-3) var(--sp-3);
  border: 1px solid var(--line-soft);
  border-radius: var(--ctl-radius);
  background: var(--field);
}
.resource-mini-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  margin: 3px 0;
}
.rm-label {
  flex: 0 0 32px;
  font-size: var(--text-2xs);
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
  font-size: var(--text-2xs);
  color: var(--ink-2);
}
.shell.sidebar-collapsed .resource-mini {
  display: none;
}

.sidebar-foot {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-1) 0;
  border-top: 1px solid var(--line-soft);
}
.theme-toggle {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  height: var(--ctl-h);
  padding: 0 var(--ctl-inset-x);
  border: 1px solid var(--line);
  background: transparent;
  color: var(--ink-2);
  border-radius: var(--ctl-radius);
  font-family: inherit;
  font-size: var(--text-sm);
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
  height: var(--ctl-h);
  border-radius: var(--ctl-radius);
  font-family: inherit;
  font-size: var(--ctl-font-sm);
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
  font-size: var(--text-2xs);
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
  border-radius: var(--ctl-radius-sm);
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
  padding-left: var(--sp-3);
  padding-right: var(--sp-3);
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
  gap: var(--sp-2);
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
  height: var(--ctl-h-sm);
  padding: 0;
  font-size: var(--text-2xs);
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
  padding: var(--sp-7);
}

/* ---------- 移动端浮动底栏 ---------- */
.dock-wrap {
  display: none;
  position: fixed;
  left: 0;
  right: 0;
  bottom: calc(10px + env(safe-area-inset-bottom));
  z-index: 30;
  padding: 0 var(--sp-3);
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
  padding: var(--sp-2) var(--sp-2);
  border-radius: var(--radius-card);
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
  border-radius: var(--radius-panel);
  border: 0;
  background: transparent;
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-2xs);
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
  gap: var(--sp-2);
  margin: 0 12px 10px;
  padding: 0 var(--ctl-pad-x-sm);
  height: var(--ctl-h);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  background: var(--surface-2, rgba(127, 127, 127, 0.06));
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-sm);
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
  padding: 1px var(--sp-1);
  border: 1px solid var(--line);
  border-radius: 4px;
  font-family: var(--mono, monospace);
  font-size: var(--text-2xs);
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
    padding: var(--sp-5) var(--sp-4) calc(96px + env(safe-area-inset-bottom));
  }
  .dock-wrap {
    display: block;
  }
  .dock-handle {
    display: block;
  }
}

/* 极窄屏：7 项均分，收紧间距/图标/字号，保证每项仍可读、触控区不小于 40px */
@media (max-width: 380px) {
  .dock {
    padding: var(--sp-1) 3px;
    gap: 0;
  }
  .dock-item {
    min-width: 0;
    height: 46px;
    gap: 1px;
  }
  .dock-item :deep(svg) {
    width: 17px;
    height: 17px;
  }
  .dock-label {
    font-size: var(--text-2xs);
    letter-spacing: 0;
    transform: scale(0.9);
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
