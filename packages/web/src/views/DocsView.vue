<script setup lang="ts">
/**
 * v0.11.4：内置使用文档。
 *
 * 左导航 + 右侧内容，全部本地渲染，不依赖外网。
 * 内容在 utils/docs-content.ts，按当前语言取对应分组。
 */
import { computed, ref } from 'vue';
import { locale, t } from '../i18n';
import { DOC_GROUPS } from '../utils/docs-content';

const groups = computed(() => DOC_GROUPS[locale.value === 'en' ? 'en' : 'zh']);
const activeId = ref(groups.value[0]?.id ?? 'start');

const activeGroup = computed(() => groups.value.find((g) => g.id === activeId.value) ?? groups.value[0]);

function pick(id: string): void {
  activeId.value = id;
}

/** 行内 `code` → <code>、`**粗体**` → <strong>；其余转义，避免把文档内容当 HTML 执行 */
function renderInline(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}
</script>

<template>
  <div class="docs">
    <nav class="docs-nav">
      <button
        v-for="g in groups"
        :key="g.id"
        class="nav-item"
        type="button"
        :class="{ on: g.id === activeId }"
        @click="pick(g.id)"
      >
        {{ g.title }}
      </button>
    </nav>

    <div class="docs-body">
      <template v-if="activeGroup">
        <section v-for="s in activeGroup.sections" :key="s.id" class="doc-section">
          <h3>{{ s.title }}</h3>
          <p v-for="(p, i) in s.paragraphs ?? []" :key="`p${i}`" class="doc-p" v-html="renderInline(p)" />
          <ol v-if="s.steps && s.steps.length" class="doc-steps">
            <li v-for="(step, i) in s.steps" :key="`s${i}`" v-html="renderInline(step)" />
          </ol>
          <table v-if="s.table && s.table.length" class="doc-table">
            <tbody>
              <tr v-for="row in s.table" :key="row.key">
                <td class="doc-key mono">{{ row.key }}</td>
                <td v-html="renderInline(row.desc)" />
              </tr>
            </tbody>
          </table>
          <pre v-if="s.code" class="doc-code"><code>{{ s.code }}</code></pre>
        </section>
      </template>
      <p v-else class="doc-p">{{ t('common.none') }}</p>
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
  padding: 18px 20px 6px;
}
.doc-section {
  margin-bottom: 26px;
}
.doc-section h3 {
  font-size: 14px;
  margin: 0 0 8px;
}
.doc-p {
  font-size: 12.5px;
  line-height: 1.75;
  color: var(--ink-2);
  margin: 0 0 8px;
}
.doc-p :deep(code),
.doc-steps :deep(code) {
  font-family: var(--mono);
  font-size: 11.5px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--field);
  border: 1px solid var(--line);
}
.doc-steps {
  margin: 0 0 10px;
  padding-left: 20px;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--ink-2);
}
.doc-table {
  display: block;
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  margin: 0 0 12px;
  font-size: 12px;
}
.doc-table td {
  border-bottom: 1px solid var(--line-soft);
  padding: 7px 8px;
  vertical-align: top;
  color: var(--ink-2);
}
.doc-key {
  width: 40%;
  color: var(--ink);
  font-weight: 600;
}
.doc-p :deep(strong),
.doc-steps :deep(strong) {
  color: var(--ink);
  font-weight: 600;
}
.doc-code {
  margin: 0 0 12px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--field);
  border: 1px solid var(--line);
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--ink-2);
}
.mono {
  font-family: var(--mono);
}
@media (max-width: 767px) {
  .docs {
    grid-template-columns: 1fr;
    gap: 12px;
  }
  .docs-body {
    padding: 14px 14px 4px;
  }
  .docs-nav {
    position: static;
    flex-direction: row;
    flex-wrap: wrap;
  }
}
</style>
