<script setup lang="ts">
/**
 * 「更多功能」—— 低频但必须存在的入口的收拢处。
 *
 * 背景：v1.0.1 之前这些东西散在两处——
 * - 设置页顶部挂三个快捷链接（会话 / IP 身份 / 文件管理），点进去是独立页面，
 *   但链接本身长得像设置分类，语义错位；
 * - 插件 / 统计 / 日志 / 关于 / 文档 埋在设置页左侧分类里，找起来要先想到「去设置」。
 *
 * 现在主导航固定 6 项（主页 / 流量 / 路由 / 站点 / 更多功能 / 设置），
 * 这些入口统一放在这里：一张网格卡片页，每张卡说明「这是什么、点进去能做什么」。
 * 设置页只保留真正的配置项，不再兼任功能入口。
 *
 * 卡片里多数链接指向设置页的 section（?section=xxx）——那是有意的：
 * 它们本身就是配置视图（插件开关、统计图表、日志流），没必要复制一份页面。
 */
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { t } from '../i18n';
import { usePluginsStore } from '../stores/plugins';

const plugins = usePluginsStore();

interface MoreEntry {
  to: string;
  titleKey: string;
  hintKey: string;
  icon: string;
  /** 归属模块：boeyu 关闭时隐藏对应入口（会话 / IP 身份属于 boeyu 域） */
  needsBoeyu?: boolean;
}

/**
 * 顺序按使用频率排：文件管理与会话最高频，配置类（插件 / 统计 / 日志）次之，
 * 关于与文档最低频。
 */
const entries: MoreEntry[] = [
  { to: '/files', titleKey: 'nav.files', hintKey: 'more.filesHint', icon: 'folder' },
  { to: '/sessions', titleKey: 'nav.sessions', hintKey: 'more.sessionsHint', icon: 'users', needsBoeyu: true },
  { to: '/sessions?tab=ip', titleKey: 'nav.ipIdentities', hintKey: 'more.ipHint', icon: 'map-pin', needsBoeyu: true },
  { to: '/settings?section=plugins', titleKey: 'nav.plugins', hintKey: 'more.pluginsHint', icon: 'puzzle' },
  { to: '/settings?section=stats', titleKey: 'nav.stats', hintKey: 'more.statsHint', icon: 'chart' },
  { to: '/settings?section=logs', titleKey: 'nav.logs', hintKey: 'more.logsHint', icon: 'scroll-text' },
  { to: '/settings?section=docs', titleKey: 'nav.docs', hintKey: 'more.docsHint', icon: 'book-open' },
  { to: '/settings?section=about', titleKey: 'nav.about', hintKey: 'more.aboutHint', icon: 'info' },
];

const visible = computed(() => entries.filter((e) => !e.needsBoeyu || plugins.boeyuEnabled));
</script>

<template>
  <div>
    <PageHeader :title="t('more.title')" :subtitle="t('more.subtitle')" />

    <div class="more-grid">
      <RouterLink v-for="e in visible" :key="e.to" :to="e.to" class="more-card">
        <span class="mc-icon"><LucideIcon :name="e.icon" :size="18" /></span>
        <span class="mc-body">
          <span class="mc-title">{{ t(e.titleKey) }}</span>
          <span class="mc-hint">{{ t(e.hintKey) }}</span>
        </span>
        <LucideIcon name="chevron-right" :size="15" class="mc-caret" />
      </RouterLink>
    </div>
  </div>
</template>

<style scoped>
.more-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
}
.more-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  color: var(--ink);
  box-shadow: var(--shadow-soft);
  transition: border-color 0.15s ease, background 0.15s ease, transform 0.12s ease;
}
.more-card:hover {
  border-color: var(--accent);
  background: var(--accent-8);
  transform: translateY(-1px);
}
.mc-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex: none;
  border-radius: 10px;
  background: var(--field);
  color: var(--accent);
}
.more-card:hover .mc-icon {
  background: var(--surface);
}
.mc-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.mc-title {
  font-size: 13.5px;
  font-weight: 650;
}
.mc-hint {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--muted);
  /* 卡片等高靠行数而不是撑高：说明文字最多两行，超出省略 */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.mc-caret {
  flex: none;
  color: var(--muted);
}
</style>
