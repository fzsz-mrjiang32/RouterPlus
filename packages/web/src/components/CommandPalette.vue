<script setup lang="ts">
/**
 * 全站搜索（⌘K / Ctrl+K / "/"）—— v1.0.1 从「只搜规则」升级为「搜全站资源」。
 *
 * 索引分三层，按「需要等待的代价」排序：
 *
 * 1. **静态索引（零请求，打开即有）**
 *    导航页、路由页的六个 Tab、更多功能的每个入口、设置的每个分类。
 *    这些是代码里写死的结构，直接构造，用户一按 ⌘K 就能立刻搜到「去哪」。
 *
 * 2. **数据索引（首次打开时后台拉一次，之后走缓存）**
 *    规则 / Workers / Pages / 站点 / 文件 / 用户（会话里的用户名、设备号、账号）。
 *    只拉轻量字段（名称、路径、ID），不拉脚本正文与请求体——
 *    全量拉一次是为了让输入零延迟，拉重字段会把「打开面板」变成一次慢查询。
 *
 * 3. **插件索引（每次输入 debounce 后请求）**
 *    由插件的 searchProvider 提供（如爬虫标记路径）。插件掌握的资源内核不知道，
 *    只能走接口；带 250ms 防抖与 800ms 服务端超时，慢插件不会拖住面板。
 *
 * 匹配与排序：
 * - 空格分词，全部命中（AND）才算匹配，比模糊打分更好预期；
 * - 打分优先级：标题前缀 > 标题包含 > 副标题/附加文本包含；
 * - 同分按分组权重（导航 10 / 数据 40 / 插件 100+），再按标题长度（短的更可能是想要的）。
 *
 * 渲染限制：分组最多 6 条、总计 60 条。搜索面板是「快速跳转」工具，
 * 不是列表页——列出 200 条既滚不完也点不准，缩窄关键词比滚动更快。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { gql, listManagedFiles } from '../api';
import { t } from '../i18n';
import LucideIcon from './LucideIcon.vue';

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [boolean] }>();

const router = useRouter();

/** 一条命中项（静态与动态索引统一结构） */
interface Hit {
  id: string;
  /** 分组 id：决定分组顺序与展示顺序 */
  group: string;
  groupLabel: string;
  weight: number;
  title: string;
  subtitle?: string;
  /** 跳转路径（含 query） */
  to: string;
  /** 预计算的小写匹配文本，避免每次输入重复拼接 */
  hay: string;
  /** 匹配得分（运行时计算，不在索引里存） */
  score?: number;
}

const GROUP_PAGE = { group: 'page', groupLabel: t('search.groupPage'), weight: 10 };
const GROUP_DATA = { group: 'data', groupLabel: t('search.groupData'), weight: 40 };

const keyword = ref('');
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);
const listRef = ref<HTMLDivElement | null>(null);

const staticHits = ref<Hit[]>([]);
const dataHits = ref<Hit[]>([]);
const pluginHits = ref<Hit[]>([]);

const loadingData = ref(false);
const dataLoaded = ref(false);
const loadingPlugin = ref(false);

/** 结果渲染上限：分组内 / 全局 */
const PER_GROUP_LIMIT = 6;
const TOTAL_LIMIT = 60;

/* ------------------------------------------------------------------ 静态索引 */

/**
 * 导航与页内入口。文案走 i18n，切换语言后重新构建（见 watch(locale)）。
 * 这里刻意把「路由页的六个 Tab」和「更多功能的每个入口」都列出来：
 * 用户搜「WAF」「Pages」时想的是功能，不是「哪个页面里」。
 */
function buildStaticHits(): Hit[] {
  const mk = (to: string, title: string, subtitle: string, extra = ''): Hit => ({
    ...GROUP_PAGE,
    id: `page:${to}`,
    title,
    subtitle,
    to,
    hay: `${title} ${subtitle} ${extra} ${to}`.toLowerCase(),
  });

  const hits: Hit[] = [
    mk('/', t('nav.home'), t('search.navHome')),
    mk('/traffic', t('nav.traffic'), t('search.navTraffic')),
    mk('/routing', t('nav.routing'), t('search.navRouting')),
    mk('/gateway', t('nav.gatewaySites'), t('search.navGateway')),
    mk('/more', t('nav.more'), t('search.navMore')),
    mk('/settings', t('nav.settings'), t('search.navSettings')),
    // 路由页六个 Tab
    mk('/routing?tab=rules', t('nav.rules'), t('search.tabRules'), 'routing rule 规则'),
    mk('/routing?tab=groups', t('nav.ruleGroups'), t('search.tabGroups'), 'routing group 规则组'),
    mk('/routing?tab=waf', t('nav.wafAccess'), t('search.tabWaf'), 'routing waf 访问控制 黑白名单'),
    mk('/routing?tab=strategy', t('nav.strategy'), t('search.tabStrategy'), 'routing strategy 策略 编辑器'),
    mk('/routing?tab=workers', t('rp.workers.title'), t('search.tabWorkers'), 'routing worker 脚本'),
    mk('/routing?tab=pages', t('rp.pages.title'), t('search.tabPages'), 'routing page 静态站点'),
    // 更多功能里的独立页
    mk('/files', t('nav.files'), t('more.filesHint')),
    mk('/sessions', t('nav.sessions'), t('more.sessionsHint')),
    mk('/sessions?tab=ip', t('nav.ipIdentities'), t('more.ipHint')),
  ];

  // 设置分类：与 SettingsView 的 categories 一一对应
  const sections: Array<[string, string]> = [
    ['appearance', t('settingsExtra.catAppearance')],
    ['console', t('settingsExtra.catConsole')],
    ['network', t('settingsExtra.catNetwork')],
    ['security', t('settingsExtra.catSecurity')],
    ['apikey', t('settingsExtra.catApiKey')],
    ['ipban', t('settingsExtra.catIpBan')],
    ['antibot', t('settingsExtra.catAntibot')],
    ['config', t('config.title')],
    ['audit', t('settingsExtra.catAudit')],
    ['stats', t('nav.stats')],
    ['plugins', t('nav.plugins')],
    ['docs', t('settingsExtra.catDocs')],
    ['logs', t('nav.logs')],
    ['about', t('nav.about')],
  ];
  for (const [id, label] of sections) {
    hits.push(mk(`/settings?section=${id}`, label, t('search.settingsSection'), `settings 设置 ${id}`));
  }
  return hits;
}

staticHits.value = buildStaticHits();

/* ------------------------------------------------------------------ 数据索引 */

const DATA_FIELDS = {
  rules: 'id name enabled matchPath matchMethod action',
  workers: 'id name route enabled',
  pages: 'id name folderName routePrefix enabled',
  sites: 'id name serverNames enabled',
};

interface RuleRow { id: string; name: string; enabled: boolean; matchPath: string; matchMethod: string | null; action: string }
interface WorkerRow { id: string; name: string; route: string; enabled: boolean }
interface PageRow { id: string; name: string; folderName: string; routePrefix: string; enabled: boolean }
interface SiteRow { id: string; name: string; serverNames: string; enabled: boolean }
interface FileRow { assetName: string; originalName: string; scope: string; size: number }
interface SessionRowLite { id: string; accountKey: string; userName: string | null; deviceKey: string | null }

/**
 * 拉取数据索引。
 *
 * 一次并发拉齐，失败的分项单独降级（`Promise.allSettled`）：
 * 某个接口挂了不该让整个搜索面板变空，能搜到多少算多少。
 * 会话只取最近 300 条——用户搜索是为了找「某个在线的账号/设备」，
 * 半年前的离线会话进索引既占内存又没有跳转价值。
 */
async function loadDataIndex(): Promise<void> {
  if (dataLoaded.value || loadingData.value) return;
  loadingData.value = true;
  try {
    const [rules, workers, pages, sites, files, sessions] = await Promise.allSettled([
      gql<{ rules: RuleRow[] }>(`query { rules { ${DATA_FIELDS.rules} } }`),
      gql<{ workers: WorkerRow[] }>(`query { workers { ${DATA_FIELDS.workers} } }`),
      gql<{ pages: PageRow[] }>(`query { pages { ${DATA_FIELDS.pages} } }`),
      gql<{ sites: SiteRow[] }>(`query { sites { ${DATA_FIELDS.sites} } }`),
      listManagedFiles('all'),
      gql<{ sessions: { items: SessionRowLite[] } }>(
        `query { sessions(limit: 300) { items { id accountKey userName deviceKey } } }`,
      ),
    ]);

    const hits: Hit[] = [];
    const push = (id: string, title: string, subtitle: string, to: string, extra = ''): void => {
      hits.push({
        ...GROUP_DATA,
        id,
        title,
        subtitle,
        to,
        hay: `${title} ${subtitle} ${extra}`.toLowerCase(),
      });
    };

    if (rules.status === 'fulfilled') {
      for (const r of rules.value.rules ?? []) {
        push(
          `rule:${r.id}`,
          r.name,
          `${r.matchMethod || '*'} ${r.matchPath} → ${r.action}${r.enabled ? '' : ` · ${t('search.disabled')}`}`,
          `/routing?tab=rules&focus=${encodeURIComponent(r.id)}`,
          r.id,
        );
      }
    }
    if (workers.status === 'fulfilled') {
      for (const w of workers.value.workers ?? []) {
        push(
          `worker:${w.id}`,
          w.name,
          w.route || t('search.manualOnly'),
          `/routing?tab=workers&focus=${encodeURIComponent(w.id)}`,
          w.id,
        );
      }
    }
    if (pages.status === 'fulfilled') {
      for (const p of pages.value.pages ?? []) {
        const prefix = p.routePrefix || '/';
        push(
          `page:${p.id}`,
          p.name,
          `${prefix} ← ${p.folderName}`,
          `/routing?tab=pages&focus=${encodeURIComponent(p.id)}`,
          p.id,
        );
      }
    }
    if (sites.status === 'fulfilled') {
      for (const s of sites.value.sites ?? []) {
        push(`site:${s.id}`, s.name, s.serverNames || t('search.noDomain'), `/gateway?tab=sites&focus=${encodeURIComponent(s.id)}`, s.id);
      }
    }
    if (files.status === 'fulfilled') {
      for (const f of files.value ?? []) {
        push(`file:${f.assetName}`, f.originalName, f.assetName, '/files', f.assetName);
      }
    }
    if (sessions.status === 'fulfilled') {
      for (const s of sessions.value.sessions?.items ?? []) {
        // 用户搜索的目标通常是「这个人/这台设备」，用用户名做主标题更直观
        const title = s.userName || s.deviceKey || s.accountKey;
        const subtitleParts = [s.userName ? s.accountKey : '', s.deviceKey ? `设备 ${s.deviceKey}` : ''].filter(Boolean);
        push(
          `user:${s.id}`,
          title,
          subtitleParts.join(' · ') || t('search.session'),
          '/sessions',
          `${s.accountKey} ${s.deviceKey ?? ''}`,
        );
      }
    }

    dataHits.value = hits;
    dataLoaded.value = true;
  } finally {
    loadingData.value = false;
  }
}

/* ------------------------------------------------------------------ 插件索引 */

let pluginTimer = 0;
let pluginSeq = 0;

/**
 * 插件搜索：debounce 250ms，且用序号丢弃过期响应
 * （输入「waf」后再输入「waf2」，先发的请求可能后到，必须丢掉）。
 */
function schedulePluginSearch(q: string): void {
  window.clearTimeout(pluginTimer);
  if (!q.trim()) {
    pluginHits.value = [];
    return;
  }
  pluginTimer = window.setTimeout(async () => {
    const seq = ++pluginSeq;
    loadingPlugin.value = true;
    try {
      const data = await gql<{
        pluginSearch: Array<{ group: string; label: string; weight: number; hits: Array<{ id: string; title: string; subtitle?: string; to: string; extra?: string }> }>;
      }>(`query($q: String!, $limit: Int) { pluginSearch(query: $q, limit: $limit) { group label weight pluginId hits { id title subtitle to extra } } }`, {
        q,
        // 面板每组只渲染 6 条，多要的既用不上也白传
        limit: PER_GROUP_LIMIT,
      });
      if (seq !== pluginSeq) return; // 过期响应
      const out: Hit[] = [];
      for (const g of data.pluginSearch ?? []) {
        for (const h of g.hits ?? []) {
          out.push({
            id: `plugin:${g.group}:${h.id}`,
            group: g.group,
            groupLabel: g.label,
            weight: g.weight ?? 100,
            title: h.title,
            subtitle: h.subtitle ?? undefined,
            to: h.to,
            hay: `${h.title} ${h.subtitle ?? ''} ${h.extra ?? ''}`.toLowerCase(),
          });
        }
      }
      pluginHits.value = out;
    } catch {
      // 插件搜索失败静默：不影响其它分组
      if (seq === pluginSeq) pluginHits.value = [];
    } finally {
      if (seq === pluginSeq) loadingPlugin.value = false;
    }
  }, 250);
}

/* ------------------------------------------------------------------ 匹配与排序 */

/** 打分：标题前缀 100 / 标题包含 60 / 副标题或附加文本 30；多关键词取最低分 */
function scoreOf(hit: Hit, tokens: string[]): number {
  const title = hit.title.toLowerCase();
  let total = 0;
  for (const tk of tokens) {
    if (title.startsWith(tk)) total += 100;
    else if (title.includes(tk)) total += 60;
    else if (hit.hay.includes(tk)) total += 30;
    else return -1; // 有一个关键词不命中就整体不匹配
  }
  return total;
}

const allHits = computed<Hit[]>(() => [...staticHits.value, ...dataHits.value, ...pluginHits.value]);

/** 分组后的结果：组内按分数排序，组间按权重 */
const grouped = computed<Array<{ group: string; label: string; weight: number; items: Hit[] }>>(() => {
  const q = keyword.value.trim().toLowerCase();
  if (!q) {
    // 空关键词：只给「导航页」，让人一眼看到能去哪（数据全量列出来没有意义）
    const nav = staticHits.value.slice(0, 8);
    return [{ group: 'page', label: GROUP_PAGE.groupLabel, weight: GROUP_PAGE.weight, items: nav }];
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = allHits.value
    .map((hit) => ({ hit, score: scoreOf(hit, tokens) }))
    .filter((x) => x.score >= 0)
    .map((x) => ({ ...x.hit, score: x.score }));

  const byGroup = new Map<string, Hit[]>();
  for (const hit of scored) {
    const list = byGroup.get(hit.group) ?? [];
    list.push(hit);
    byGroup.set(hit.group, list);
  }

  const out: Array<{ group: string; label: string; weight: number; items: Hit[] }> = [];
  for (const [group, items] of byGroup) {
    items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.title.length - b.title.length);
    out.push({
      group,
      label: items[0].groupLabel,
      weight: items[0].weight,
      items: items.slice(0, PER_GROUP_LIMIT),
    });
  }
  out.sort((a, b) => a.weight - b.weight);
  return out;
});

/** 扁平化列表：键盘上下键要在所有分组之间连续移动 */
const flat = computed<Hit[]>(() => {
  const list: Hit[] = [];
  for (const g of grouped.value) {
    for (const item of g.items) {
      if (list.length >= TOTAL_LIMIT) break;
      list.push(item);
    }
  }
  return list;
});

/* ------------------------------------------------------------------ 交互 */

function close(): void {
  emit('update:modelValue', false);
}

function pick(hit: Hit): void {
  close();
  void router.push(hit.to);
}

function move(delta: number): void {
  const total = flat.value.length;
  if (total === 0) return;
  activeIndex.value = (activeIndex.value + delta + total) % total;
  void nextTick(() => {
    const el = listRef.value?.querySelector<HTMLElement>(`[data-idx="${activeIndex.value}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  });
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    move(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    move(-1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const hit = flat.value[activeIndex.value];
    if (hit) pick(hit);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    close();
  }
}

/** 当前高亮项在扁平列表里的序号 */
function indexOf(hit: Hit): number {
  return flat.value.indexOf(hit);
}

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) {
      window.clearTimeout(pluginTimer);
      return;
    }
    keyword.value = '';
    activeIndex.value = 0;
    pluginHits.value = [];
    // 静态索引已在 setup 时构建好，面板立即可用；
    // 数据索引后台补（首次打开会多等一次请求，之后走缓存）
    void loadDataIndex();
    // 每次打开重新拉一次插件结果不必：关键词为空时不请求，输入后自然触发
    await nextTick();
    inputRef.value?.focus();
  },
);

watch(keyword, (q) => {
  activeIndex.value = 0;
  schedulePluginSearch(q);
});

// 第4条：页面入口不再随 boeyu 开关隐藏；插件搜索结果由后端按启用状态过滤，
// 这里不再监听 boeyuEnabled 主动清空（避免误伤正在输入的搜索）。

onBeforeUnmount(() => window.clearTimeout(pluginTimer));
</script>

<template>
  <div v-if="modelValue" class="cp-mask" @click.self="close">
    <div class="cp" role="dialog" aria-modal="true" :aria-label="t('search.title')">
      <div class="cp-head">
        <LucideIcon name="search" :size="16" />
        <input
          ref="inputRef"
          v-model="keyword"
          class="cp-input"
          type="text"
          :placeholder="t('search.placeholder')"
          @keydown="onKeydown"
        />
        <span v-if="loadingData || loadingPlugin" class="cp-loading mono">{{ t('search.indexing') }}</span>
        <button class="cp-esc" type="button" :title="t('common.close')" @click="close">
          <LucideIcon name="x" :size="13" />
        </button>
      </div>

      <div ref="listRef" class="cp-list">
        <p v-if="flat.length === 0" class="cp-hint">
          {{ loadingData ? t('search.indexing') : t('search.empty') }}
        </p>

        <template v-for="g in grouped" :key="g.group">
          <div v-if="g.items.length" class="cp-group">
            <div class="cp-group-head">
              <span>{{ g.label }}</span>
              <span class="cp-group-count mono">{{ g.items.length }}</span>
            </div>
            <button
              v-for="hit in g.items"
              :key="hit.id"
              type="button"
              class="cp-row"
              :class="{ on: indexOf(hit) === activeIndex }"
              :data-idx="indexOf(hit)"
              @mouseenter="activeIndex = indexOf(hit)"
              @click="pick(hit)"
            >
              <span class="cp-row-main">
                <span class="cp-title ellipsis">{{ hit.title }}</span>
                <span v-if="hit.subtitle" class="cp-sub ellipsis">{{ hit.subtitle }}</span>
              </span>
              <LucideIcon name="chevron-right" :size="13" class="cp-caret" />
            </button>
          </div>
        </template>
      </div>

      <div class="cp-foot">
        <span class="mono">↑↓</span>
        <span>{{ t('search.moveHint') }}</span>
        <span class="mono">Enter</span>
        <span>{{ t('search.pickHint') }}</span>
        <span class="mono">Esc</span>
        <span>{{ t('common.close') }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cp-mask {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 11vh var(--sp-4) var(--sp-4);
  background: rgba(0, 0, 0, 0.38);
  backdrop-filter: blur(2px);
}
.cp {
  display: flex;
  flex-direction: column;
  width: min(640px, 100%);
  max-height: min(72vh, 620px);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  background: var(--surface);
  box-shadow: 0 24px 60px -24px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}
.cp-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-3) var(--sp-4);
  border-bottom: 1px solid var(--line);
  color: var(--muted);
}
.cp-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-1, var(--ink));
  font-family: inherit;
  font-size: var(--text-md);
}
.cp-loading {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--muted);
}
.cp-esc {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.cp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--sp-2);
}
.cp-hint {
  margin: 0;
  padding: var(--sp-6) var(--sp-3);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--muted);
}
.cp-group + .cp-group {
  margin-top: 4px;
}
.cp-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp-2) var(--sp-3) var(--sp-1);
  font-size: var(--text-2xs);
  font-weight: 650;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--muted);
}
.cp-group-count {
  font-size: var(--text-2xs);
  opacity: 0.7;
}
.cp-row {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  width: 100%;
  padding: var(--sp-2) var(--sp-3);
  border: none;
  border-radius: var(--ctl-radius-sm);
  background: transparent;
  color: var(--text-1, var(--ink));
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.cp-row.on {
  background: var(--accent-8);
}
.cp-row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.cp-title {
  font-size: var(--text-md);
  font-weight: 600;
}
.cp-sub {
  font-size: var(--text-xs);
  color: var(--muted);
  font-family: var(--mono);
}
.cp-caret {
  flex: none;
  color: var(--muted);
  opacity: 0;
}
.cp-row.on .cp-caret {
  opacity: 1;
}
.cp-foot {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--sp-2) var(--sp-3);
  padding: var(--sp-2) var(--sp-4);
  border-top: 1px solid var(--line);
  font-size: var(--text-xs);
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
}

@media (max-width: 640px) {
  .cp-mask {
    padding: 3vh var(--sp-2) var(--sp-2);
  }
  .cp {
    max-height: min(88vh, 760px);
  }
  .cp-input {
    font-size: var(--text-lg); /* 防 iOS 聚焦缩放 */
  }
  .cp-foot {
    display: none;
  }
}
</style>
