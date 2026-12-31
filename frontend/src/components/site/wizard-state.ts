export type WizardKind = 'proxy' | 'pages' | 'redirect'
export type HttpsMode = 'skip' | 'self' | 'acme'

export interface UpstreamDraft {
  scheme: 'http' | 'https'
  host: string
  port: number
  path: string
}

export interface PageDraft {
  dir: string
  newDir: string
  spa: boolean
  file: File | null
  alsoSite: boolean
}

export interface RedirectDraft {
  target: string
  status: number
}

export interface HttpsDraft {
  mode: HttpsMode
  domain: string
  altNames: string
  days: number
  email: string
}

export interface CreatedRef {
  key: string
  label: string
  link?: { name: string; params?: Record<string, string> }
  error?: string
  retry?: () => Promise<void>
}

/** 建站向导状态（PRD §5、架构 §4.3 WizardState） */
export interface WizardState {
  step: number
  kind: WizardKind
  name: string
  hostsText: string
  upstream: UpstreamDraft
  page: PageDraft
  redirect: RedirectDraft
  https: HttpsDraft
  tlsListen: string
  infoLoaded: boolean
  hasIndexHtml: boolean
  created: CreatedRef[]
  busy: boolean
  error: string
}

export function createWizardState(kind: WizardKind = 'proxy'): WizardState {
  return {
    step: 1,
    kind,
    name: '',
    hostsText: '',
    upstream: { scheme: 'http', host: '127.0.0.1', port: 8080, path: '' },
    page: { dir: '', newDir: '', spa: false, file: null, alsoSite: false },
    redirect: { target: '', status: 302 },
    https: { mode: 'skip', domain: '', altNames: '', days: 90, email: '' },
    tlsListen: '',
    infoLoaded: false,
    hasIndexHtml: true,
    created: [],
    busy: false,
    error: '',
  }
}
