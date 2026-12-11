import { onMounted, ref } from 'vue';

/**
 * RP++ 首页「仓库动态」数据源：GitHub 公开 API（无需 token）。
 *
 * - 拉取最新 3 条 release + 最新 5 条 commit；
 * - 浏览器直连 api.github.com（公开接口，匿名 60 次/小时足够）；
 * - 完全离线 / 网络失败时静默降级为空，界面显示「暂无动态」，绝不影响首页其它功能；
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

const RELEASES_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=3`;
const COMMITS_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits?per_page=5`;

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

      items.value = [...releases, ...commits];
      if (items.value.length === 0) error.value = true;
    } catch {
      error.value = true;
      items.value = [];
    } finally {
      window.clearTimeout(timer);
      loading.value = false;
    }
  }

  onMounted(() => void load());

  return { items, loading, error, load, repoUrl: REPO_URL };
}
