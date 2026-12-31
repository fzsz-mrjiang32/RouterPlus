import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api, type Cert, type Page, type Site } from '../api'
import { certsForSite, daysLeft } from '../utils/certs'

export interface Conflict {
  kind: 'site' | 'page'
  id: number
  name: string
  host: string
}

export interface CertState {
  matched: string[]
  wildcard: boolean
  daysLeft: number
  hasCert: boolean
}

/**
 * 全量快照：站点列表、页面、证书一次拉齐，给待办条、Host 冲突、证书状态和站点作用域共用，
 * 口径只有一处。写操作后调用 refreshAll() 即可让侧栏与列表当场刷新。
 */
export const useSitesStore = defineStore('sites', () => {
  const sites = ref<Site[]>([])
  const pages = ref<Page[]>([])
  const certs = ref<Cert[]>([])
  const loaded = ref(false)
  const loading = ref(false)

  async function refreshAll() {
    loading.value = true
    try {
      const [s, p, c] = await Promise.all([api.listSites(), api.listPages(), api.listCerts()])
      sites.value = s ?? []
      pages.value = p ?? []
      certs.value = c ?? []
      loaded.value = true
    } finally {
      loading.value = false
    }
  }

  /** 检测一组 Host 是否被别的站点或页面占用（排除自己） */
  function conflictsOf(names: string[], exceptId?: number): Conflict[] {
    const targets = names.map((n) => n.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean)
    const out: Conflict[] = []
    for (const host of targets) {
      for (const s of sites.value) {
        if (s.system || s.id === exceptId) continue
        if ((s.serverNames ?? []).some((n) => n.trim().toLowerCase().replace(/\.$/, '') === host)) {
          out.push({ kind: 'site', id: s.id, name: s.name, host })
        }
      }
      for (const p of pages.value) {
        if (p.domain.trim().toLowerCase() === host) {
          out.push({ kind: 'page', id: p.id, name: p.domain, host })
        }
      }
    }
    return out
  }

  /** 站点的证书状态：用于列表、概览与缺证书提示 */
  function certStatusOf(site: Site): CertState {
    const matched = certsForSite(site, certs.value)
    const best = matched[0]
    return {
      matched: matched.map((m) => m.cert.domain),
      wildcard: matched.some((m) => m.wildcard),
      daysLeft: best ? daysLeft(best.cert.expiresAt) : 0,
      hasCert: matched.length > 0,
    }
  }

  const userSites = computed(() => sites.value.filter((s) => !s.system))
  const siteById = computed(() => (id: number) => sites.value.find((s) => s.id === id) ?? null)

  return {
    sites, pages, certs, loaded, loading, userSites, siteById,
    refreshAll, conflictsOf, certStatusOf,
  }
})
