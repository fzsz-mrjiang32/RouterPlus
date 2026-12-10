<script setup lang="ts">
/**
 * v0.11.8：内置使用文档。
 *
 * 文档内容从 GitHub 仓库 docs/*.md 拉取渲染（marked + DOMPurify），与源码同源；
 * 拉取失败自动回退到本地内嵌内容，离线也能看。统一 markdown-body 样式，
 * 各级标题/正文/代码字体大小固定，杜绝字体大小不一致。
 */
import { computed, ref, watch } from 'vue';
import { locale, t } from '../i18n';
import { DOC_ENTRIES, loadDocHtml } from '../utils/docs-source';

const activeId = ref(DOC_ENTRIES[0]?.id ?? 'deployment');
const html = ref('');
const from = ref<'github' | 'local' | 'loading'>('loading');
const loadError = ref(false);
let seq = 0;

const activeEntry = computed(() => DOC_ENTRIES.find((e) => e.id === activeId.value) ?? DOC_ENTRIES[0]);

async function load(): Promise<void> {
  const entry = activeEntry.value;
  if (!entry) return;
  const my = ++seq;
  html.value = '';
  from.value = 'loading';
  loadError.value = false;
  try {
    const result = await loadDocHtml(entry, locale.value === 'en' ? 'en' : 'zh');
    if (my !== seq) return; // 快速切换时丢弃过期响应
    html.value = result.html;
    from.value = result.from;
  } catch {
    if (my !== seq) return;
    loadError.value = true;
    from.value = 'local';
  }
}

function pick(id: string): void {
  if (id === activeId.value) return;
  activeId.value = id;
  void load();
}

watch(locale, () => void load());
void load();
</script>

<template>
  <div class="docs">
    <nav class="docs-nav">
      <button
        v-for="e in DOC_ENTRIES"
        :key="e.id"
        class="nav-item"
        type="button"
        :class="{ on: e.id === activeId }"
        @click="pick(e.id)"
      >
        {{ e.title }}
      </button>
    </nav>

    <div class="docs-body">
      <div class="doc-source">
        <span class="pill" :class="from === 'github' ? 'pill--ok' : 'pill--warn'">
          {{ from === 'loading' ? t('docs.loading') : from === 'github' ? t('docs.sourceGithub') : t('docs.sourceLocal') }}
        </span>
        <button class="btn btn--sm" type="button" :disabled="from === 'loading'" @click="load">
          {{ t('common.refresh') }}
        </button>
      </div>
      <p v-if="loadError" class="doc-error">{{ t('docs.loadFailed') }}</p>
      <div v-if="from === 'loading'" class="doc-loading">{{ t('common.loading') }}</div>
      <!-- 文档 HTML 来自 marked + DOMPurify 消毒，禁止脚本执行 -->
      <article v-else class="markdown-body" v-html="html" />
    </div>
  </div>
</template>

<style scoped>
.docs {
  display: grid;
  grid-template-columns: 168px minmax(0, 1fr);
  gap: 22px;
  align-items: start;
}
.docs-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  position: sticky;
  top: 12px;
}
.nav-item {
  appearance: none;
  border: 0;
  background: transparent;
  text-align: left;
  padding: 7px 10px;
  border-radius: 8px;
  font-family: inherit;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
}
.nav-item:hover {
  background: var(--hover-bg);
}
.nav-item.on {
  background: var(--accent-8);
  color: var(--accent);
  font-weight: 600;
}
.docs-body {
  min-width: 0;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow-soft);
  padding: 14px 20px 28px;
}
.doc-source {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  margin-bottom: 14px;
}
.doc-error {
  font-size: 12px;
  color: var(--danger, #ef4444);
  margin: 0 0 10px;
}
.doc-loading {
  font-size: 12.5px;
  color: var(--muted);
  padding: 24px 0;
}
.mono {
  font-family: var(--mono);
}

/* ---- 统一 markdown 排版：固定各级字体大小，避免不一致 ---- */
.markdown-body {
  font-size: 13px;
  line-height: 1.75;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.markdown-body :deep(h1) {
  font-size: 21px;
  line-height: 1.4;
  margin: 4px 0 16px;
  color: var(--ink);
  font-weight: 700;
}
.markdown-body :deep(h2) {
  font-size: 17px;
  line-height: 1.45;
  margin: 26px 0 10px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line-soft);
  color: var(--ink);
  font-weight: 650;
}
.markdown-body :deep(h3) {
  font-size: 14.5px;
  line-height: 1.5;
  margin: 20px 0 8px;
  color: var(--ink);
  font-weight: 650;
}
.markdown-body :deep(h4) {
  font-size: 13px;
  margin: 16px 0 6px;
  color: var(--ink);
  font-weight: 650;
}
.markdown-body :deep(p) {
  margin: 0 0 12px;
}
.markdown-body :deep(ul),
.markdown-body :deep(ol) {
  margin: 0 0 12px;
  padding-left: 22px;
}
.markdown-body :deep(li) {
  margin: 3px 0;
}
.markdown-body :deep(strong) {
  color: var(--ink);
  font-weight: 650;
}
.markdown-body :deep(a) {
  color: var(--accent);
  text-decoration: none;
}
.markdown-body :deep(a:hover) {
  text-decoration: underline;
}
.markdown-body :deep(code) {
  font-family: var(--mono);
  font-size: 12px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--field);
  border: 1px solid var(--line);
}
.markdown-body :deep(pre) {
  margin: 0 0 14px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--field);
  border: 1px solid var(--line);
  overflow-x: auto;
}
.markdown-body :deep(pre code) {
  font-size: 12px;
  line-height: 1.6;
  padding: 0;
  border: 0;
  background: transparent;
}
.markdown-body :deep(blockquote) {
  margin: 0 0 12px;
  padding: 8px 14px;
  border-left: 3px solid var(--accent);
  border-radius: 0 8px 8px 0;
  background: var(--field);
  color: var(--muted);
}
.markdown-body :deep(table) {
  display: block;
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 0 0 14px;
  font-size: 12px;
}
.markdown-body :deep(th),
.markdown-body :deep(td) {
  border: 1px solid var(--line-soft);
  padding: 7px 9px;
  vertical-align: top;
  text-align: left;
}
.markdown-body :deep(th) {
  background: var(--field);
  color: var(--ink);
  font-weight: 650;
}
.markdown-body :deep(hr) {
  border: 0;
  border-top: 1px solid var(--line-soft);
  margin: 20px 0;
}
.markdown-body :deep(img) {
  max-width: 100%;
  border-radius: 8px;
}
@media (max-width: 767px) {
  .docs {
    grid-template-columns: 1fr;
    gap: 12px;
  }
  .docs-body {
    padding: 12px 14px 20px;
  }
  .docs-nav {
    position: static;
    flex-direction: row;
    flex-wrap: wrap;
  }
}
</style>
