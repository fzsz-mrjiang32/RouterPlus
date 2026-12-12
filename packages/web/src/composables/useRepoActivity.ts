import { onMounted, ref } from 'vue';
import { sortByTimeDesc } from '../utils/repo-activity';

/**
 * RP++ 首页「仓库动态」数据源：GitHub 公开 API（无需 token）。
 *
 * - 默认取前 20 条活动（release + commit 合并后截断），避免一次铺满整页；
 * - 浏览器直连 api.github.com（公开接口，匿名 60 次/小时足够）；
 * - 完全离线 / 网络失败时回退到 localStorage 里上次成功的结果（RP++ 缓存兜底），
 *   连缓存也没有才显示「暂无动态」，绝不影响首页其它功能；
 * - 仓库地址集中在此，避免硬编码散落。
 */
export const REPO_OWNER = 'fzsz-mrjiang32';
export const REPO_NAME = 'RouterPlus';
export const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;

export interface ReleaseItem {
  kind: 'release';
  title: string;
  body: string;
  url: string;
  at: string;
  tag: string;
}

export interface CommitItem {
  kind: 'commit';
  title: string;
  body: string;
  url: string;
  at: string;
  sha: string;
  author: string;
}

export type RepoActivityItem = ReleaseItem | CommitItem;

/** 默认只取前 20 条活动：容器限高 + 上下滚动（见 WelcomeView 的 .repo-list） */
export const REPO_ACTIVITY_LIMIT = 20;

const RELEASES_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=${REPO_ACTIVITY_LIMIT}`;
const COMMITS_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits?per_page=${REPO_ACTIVITY_LIMIT}`;

/** 本地缓存：网络失败时兜底展示上次成功结果（含时间戳，24h 有效） */
const CACHE_KEY = 'rpplus.repo-activity.v1';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface CachedActivity {
  at: number;
  items: RepoActivityItem[];
}

function readCache(): RepoActivityItem[] {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CachedActivity;
    if (!parsed || !Array.isArray(parsed.items) || Date.now() - parsed.at > CACHE_TTL_MS) return [];
    // 旧缓存是「发布在前、提交在后」的分区顺序，读取时按时间重排以保持一致
    return sortByTimeDesc(parsed.items);
  } catch {
    return [];
  }
}

function writeCache(items: RepoActivityItem[]): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), items } satisfies CachedActivity));
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, {
    signal,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'RouterPlus-console' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<unknown>;
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() || '';
}

export function useRepoActivity() {
  const items = ref<RepoActivityItem[]>([]);
  const loading = ref(true);
  const error = ref(false);

  async function load(): Promise<void> {
    loading.value = true;
    error.value = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
      const [releasesRaw, commitsRaw] = await Promise.all([
        fetchJson(RELEASES_API, controller.signal).catch(() => []),
        fetchJson(COMMITS_API, controller.signal).catch(() => []),
      ]);

      const releases: ReleaseItem[] = Array.isArray(releasesRaw)
        ? (releasesRaw as Array<Record<string, unknown>>).map((r) => ({
            kind: 'release' as const,
            title: typeof r.name === 'string' && r.name.trim() ? r.name : String(r.tag_name ?? 'Release'),
            body: firstLine(typeof r.body === 'string' ? r.body : ''),
            url: typeof r.html_url === 'string' ? r.html_url : REPO_URL,
            at: typeof r.published_at === 'string' ? r.published_at : '',
            tag: String(r.tag_name ?? ''),
          }))
        : [];

      const commits: CommitItem[] = Array.isArray(commitsRaw)
        ? (commitsRaw as Array<Record<string, unknown>>).map((c) => {
            const commit = (c.commit ?? {}) as Record<string, unknown>;
            const author = (commit.author ?? {}) as Record<string, unknown>;
            return {
              kind: 'commit' as const,
              title: firstLine(typeof commit.message === 'string' ? commit.message : ''),
              body: '',
              url: typeof c.html_url === 'string' ? c.html_url : REPO_URL,
              at: typeof author.date === 'string' ? author.date : '',
              sha: shortSha(String(c.sha ?? '')),
              author: typeof author.name === 'string' ? author.name : '',
            };
          })
        : [];

      // 发布与提交按时间统一倒序混排（不再发布全堆在提交上面），再取前 20 条（容器限高，其余滚动查看）
      items.value = sortByTimeDesc([...releases, ...commits]).slice(0, REPO_ACTIVITY_LIMIT);
      if (items.value.length > 0) {
        writeCache(items.value); // 成功拉取即更新本地缓存
        error.value = false;
      } else {
        // 拉取成功但内容为空：也尝试用缓存兜底
        const cached = readCache();
        if (cached.length > 0) {
          items.value = cached;
          error.value = false;
        } else {
          error.value = true;
        }
      }
    } catch {
      // 网络失败：回退到上次成功的缓存（RP++ 缓存兜底）
      const cached = readCache();
      if (cached.length > 0) {
        items.value = cached;
        error.value = false;
      } else {
        error.value = true;
        items.value = [];
      }
    } finally {
      window.clearTimeout(timer);
      loading.value = false;
    }
  }

  onMounted(() => void load());

  return { items, loading, error, load, repoUrl: REPO_URL };
}
