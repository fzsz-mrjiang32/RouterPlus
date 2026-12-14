<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import LucideIcon from '../components/LucideIcon.vue';
import PageHeader from '../components/PageHeader.vue';
import { gql } from '../api';
import { fetchDnsRecords, fetchDnsZones, upsertDnsRecord, deleteDnsRecord } from '../api';
import { t } from '../i18n';
import { useIsMobile } from '../composables/useMedia';
import { useQueryTab } from '../composables/useQueryTab';
import { dnsTypeClass, dnsTtlLabel, isCfWorkersRecord } from '../utils/dns-display';
import type { CertificateDetail, CertificateRow, DnsAccount, DnsRecord, DnsZone, IdentityModule, PortStatus, Site } from '../types';

const isMobile = useIsMobile();

/**
 * F10.1 页内 Tab：站点 / 证书 / 身份模块 / 端口 / DNS。
 * 原 /gateway/ports、/gateway/dns 独立页下沉为 pane，旧路径 redirect 到 ?tab=。
 */
const tab = useQueryTab('tab', ['sites', 'certs', 'modules', 'ports', 'dns'], 'sites');
const loading = ref(false);
const saving = ref(false);
const busy = ref<string | null>(null);

const sites = ref<Site[]>([]);
const certs = ref<CertificateRow[]>([]);
const accounts = ref<DnsAccount[]>([]);
const modules = ref<IdentityModule[]>([]);
const ports = ref<PortStatus[]>([]);

/** v2.0.0-a14：手工端口（可设置入站协议） */
const portDraft = reactive({ port: 0, protocol: 'http', note: '' });
async function savePort(): Promise<void> {
  const port = Number(portDraft.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    ElMessage.warning(t('gateway.portInvalid'));
    return;
  }
  try {
    await gql(
      `mutation($input: GatewayPortInput!) { saveGatewayPort(input: $input) { id } }`,
      { input: { port, protocol: portDraft.protocol, note: portDraft.note.trim() || null, tls: false, enabled: true } },
    );
    ElMessage.success(t('gateway.portSaved'));
    portDraft.port = 0;
    portDraft.note = '';
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('gateway.portSaveFailed'));
  }
}
async function removePort(port: number): Promise<void> {
  try {
    await ElMessageBox.confirm(t('gateway.portRemoveConfirm', { p: port }), t('common.delete'), { type: 'warning' });
  } catch { return; }
  try {
    // declared 端口的 id 形如 port:<n>？实际 id 为数据库 cuid；用 gatewayPorts 取 id
    const data = await gql<{ gatewayPorts: Array<{ id: string; port: number }> }>(
      `query { gatewayPorts { id port } }`,
    );
    const row = data.gatewayPorts.find((r) => r.port === port);
    if (!row) { ElMessage.error(t('gateway.portNotFound')); return; }
    await gql(`mutation($id: ID!) { deleteGatewayPort(id: $id) { id } }`, { id: row.id });
    ElMessage.success(t('gateway.portRemoved'));
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('gateway.portRemoveFailed'));
  }
}

const SITE_FIELDS = `id name enabled listenPort tlsPort protocols portBindings serverNames sourcePath tls certificateId
  targetScheme targetHost targetPort targetPath preserveHost identityModuleId extraHeaders isConsole orderNo note publicUrls upstream
  blockExploits blockWebsocket http2 cacheEnabled cacheTtl`;

const CERT_FIELDS = `id domain altNames provider challenge status expiresAt lastError dnsAccountId keyType
  autoRenew hasKey daysLeft note createdAt`;

const MODULE_FIELDS = `id name kind config enabled note siteIds createdAt`;

const DNS_FIELDS = `id name provider apiTokenMasked zoneId autoDns publicIp note createdAt`;

/* ---------------- 站点 ---------------- */

const siteDialog = ref(false);
const editingSiteId = ref<string | null>(null);
const siteForm = reactive({
  name: '',
  enabled: true,
  listenPort: 80,
  tlsPort: 443,
  protocols: 'both',
  /** v0.10.0 G9：一个站点可绑多个端口，每项 { port, tls, certificateId } */
  portBindings: [] as SitePortBindingForm[],
  serverNames: '',
  sourcePath: '',
  tls: true,
  certificateId: '',
  targetScheme: 'https',
  targetHost: '',
  targetPort: 443,
  targetPath: '',
  preserveHost: false,
  identityModuleId: '',
  extraHeaders: '{}',
  note: '',
  autoCert: true,
  blockExploits: false,
  blockWebsocket: false,
  http2: true,
  cacheEnabled: false,
  cacheTtl: 60,
});

interface SitePortBindingForm { port: number; tls: boolean; certificateId: string }

/** 端口列表操作 */
function addPortBinding(tls: boolean): void {
  siteForm.portBindings.push({ port: tls ? 443 : 80, tls, certificateId: '' });
}
function removePortBinding(idx: number): void {
  siteForm.portBindings.splice(idx, 1);
}

function resetSiteForm(): void {
  editingSiteId.value = null;
  Object.assign(siteForm, {
    name: '',
    enabled: true,
    listenPort: 80,
    tlsPort: 443,
    protocols: 'both',
    portBindings: [{ port: 80, tls: false, certificateId: '' }, { port: 443, tls: true, certificateId: '' }],
    serverNames: '',
    sourcePath: '',
    tls: true,
    certificateId: '',
    targetScheme: 'https',
    targetHost: '',
    targetPort: 443,
    targetPath: '',
    preserveHost: false,
    identityModuleId: '',
    extraHeaders: '{}',
    note: '',
    autoCert: true,
    blockExploits: false,
    blockWebsocket: false,
    http2: true,
    cacheEnabled: false,
    cacheTtl: 60,
  });
}

/* ------- 站点证书模式：自签 / 已有 / LE 域名挑战 / LE HTTP 挑战 / 上传 ------- */

type SiteCertMode = 'existing' | 'self' | 'le-dns' | 'le-http' | 'upload';
const siteCertMode = ref<SiteCertMode>('existing');
const siteCert = reactive({ dnsAccountId: '', keyType: 'ec-256', certPem: '', keyPem: '' });
/** LE 挑战已在后台发起（保存站点时用于切换成功提示） */
const siteCertPending = ref(false);

function resetSiteCert(): void {
  siteCertMode.value = 'existing';
  siteCertPending.value = false;
  Object.assign(siteCert, { dnsAccountId: accounts.value[0]?.id ?? '', keyType: 'ec-256', certPem: '', keyPem: '' });
}

/** 站点主域名：第一个非通配符的 serverName（通配符无法作为证书 CN 签发自签/上传） */
function sitePrimaryDomain(): string {
  const names = siteForm.serverNames.split(',').map((s) => s.trim()).filter(Boolean);
  return names.find((n) => !n.startsWith('*')) ?? names[0] ?? '';
}

/** 站点域名含通配符 → HTTP-01 无法验证（ACME 规范），只能 DNS-01 */
const siteIsWildcard = computed(() =>
  siteForm.serverNames.split(',').map((s) => s.trim()).some((n) => n.startsWith('*')),
);

/**
 * 按当前证书模式准备证书并把 id 写回 siteForm.certificateId。
 * LE 两种挑战只创建证书记录并后台签发（与证书页行为一致），不阻塞保存站点。
 */
async function resolveSiteCert(): Promise<void> {
  siteCertPending.value = false;
  const mode = siteCertMode.value;
  if (mode === 'existing') {
    siteForm.certificateId = siteForm.certificateId || '';
    return;
  }
  const domain = sitePrimaryDomain();
  if (!domain) throw new Error(t('gateway.certNeedDomain'));
  if (mode === 'self') {
    const r = await gql<{ createSelfSignedCert: { id: string } }>(
      `mutation($d: String!, $a: String) { createSelfSignedCert(domain: $d, altNames: $a) { id } }`,
      { d: domain, a: siteForm.serverNames || null },
    );
    siteForm.certificateId = r.createSelfSignedCert.id;
    return;
  }
  if (mode === 'upload') {
    if (!siteCert.certPem.trim() || !siteCert.keyPem.trim()) throw new Error(t('gateway.certUploadRequired'));
    const r = await gql<{ uploadCertificate: { id: string } }>(
      `mutation($d: String!, $c: String!, $k: String!, $a: String) { uploadCertificate(domain: $d, certPem: $c, keyPem: $k, altNames: $a) { id } }`,
      { d: domain, c: siteCert.certPem, k: siteCert.keyPem, a: null },
    );
    siteForm.certificateId = r.uploadCertificate.id;
    return;
  }
  // LE：域名挑战（DNS-01）/ HTTP 挑战（HTTP-01）
  const challenge = mode === 'le-dns' || siteIsWildcard.value ? 'dns-01' : 'http-01';
  const alt = siteForm.serverNames.split(',').map((s) => s.trim()).filter((n) => n && n !== domain).join(',');
  const r = await gql<{ createCertificate: { id: string } }>(
    `mutation($d: String!, $a: String, $acc: String, $kt: String, $ch: String) {
      createCertificate(domain: $d, altNames: $a, dnsAccountId: $acc, keyType: $kt, challenge: $ch) { id }
    }`,
    {
      d: domain,
      a: alt || null,
      acc: challenge === 'dns-01' ? siteCert.dnsAccountId || null : null,
      kt: siteCert.keyType,
      ch: challenge,
    },
  );
  siteForm.certificateId = r.createCertificate.id;
  // 签发耗时（DNS 传播 / LE 验证），后台跑，前端靠证书页轮询看结果
  void gql(`mutation($id: ID!) { issueCertificate(id: $id) }`, { id: r.createCertificate.id }).catch(
    () => undefined,
  );
  siteCertPending.value = true;
}

function openCreateSite(): void {
  resetSiteForm();
  resetSiteCert();
  siteDialog.value = true;
}

/** v0.10.0：解析端口绑定，空/非法时按旧协议模式构造（兼容存量站点） */
function parseSitePortBindings(s: Site): SitePortBindingForm[] {
  const raw = String((s as Site & { portBindings?: string }).portBindings ?? '').trim();
  if (raw) {
    try {
      const arr = JSON.parse(raw) as Array<{ port?: number; tls?: boolean; certificateId?: string }>;
      if (Array.isArray(arr) && arr.length) {
        return arr
          .filter((b) => Number.isInteger(b.port) && (b.port ?? 0) >= 1 && (b.port ?? 0) <= 65535)
          .map((b) => ({ port: Number(b.port), tls: !!b.tls, certificateId: b.certificateId ?? '' }));
      }
    } catch {
      /* 非法 JSON，回退旧字段 */
    }
  }
  // 旧字段兼容
  const out: SitePortBindingForm[] = [];
  const proto = s.protocols || 'legacy';
  if (proto === 'both' || proto === 'http' || proto === 'legacy') {
    out.push({ port: s.listenPort, tls: proto === 'legacy' ? !!s.tls : false, certificateId: s.certificateId ?? '' });
  }
  if (proto === 'both' || proto === 'https') {
    out.push({ port: s.tlsPort, tls: true, certificateId: s.certificateId ?? '' });
  }
  return out;
}

function openEditSite(s: Site): void {
  editingSiteId.value = s.id;
  Object.assign(siteForm, {
    name: s.name,
    enabled: s.enabled,
    listenPort: s.listenPort,
    tlsPort: s.tlsPort,
    protocols: s.protocols || 'legacy',
    portBindings: parseSitePortBindings(s),
    serverNames: s.serverNames,
    sourcePath: s.sourcePath || '',
    tls: s.tls,
    certificateId: s.certificateId ?? '',
    targetScheme: s.targetScheme,
    targetHost: s.targetHost,
    targetPort: s.targetPort,
    targetPath: s.targetPath,
    preserveHost: s.preserveHost,
    identityModuleId: s.identityModuleId ?? '',
    extraHeaders: s.extraHeaders || '{}',
    note: s.note ?? '',
    autoCert: false,
    blockExploits: s.blockExploits === true,
    blockWebsocket: s.blockWebsocket === true,
    http2: s.http2 !== false,
    cacheEnabled: s.cacheEnabled === true,
    cacheTtl: typeof s.cacheTtl === 'number' ? s.cacheTtl : 60,
  });
  resetSiteCert();
  siteDialog.value = true;
}

/** 弹窗里的路径映射预览：a.com/fzsz -> logs.boeyu.com/boeyuLogs */
const mappingPreview = computed(() => {
  const domain = (siteForm.serverNames.split(',')[0] || 'example.com').trim();
  const inPrefix = normPrefix(siteForm.sourcePath);
  const outPrefix = normPrefix(siteForm.targetPath);
  const host = siteForm.targetHost.trim() || 'upstream';
  const scheme = siteForm.targetScheme;
  const port = Number(siteForm.targetPort) || 443;
  const out = `${scheme}://${host}${port === (scheme === 'https' ? 443 : 80) ? '' : `:${port}`}${outPrefix}/…`;
  return `${domain}${inPrefix}/…  →  ${out}`;
});

function normPrefix(raw: string): string {
  const s = String(raw || '').trim();
  if (!s || s === '/') return '';
  return '/' + s.replace(/^\/+/, '').replace(/\/+$/, '');
}

const siteInput = computed(() => ({
  name: siteForm.name,
  enabled: siteForm.enabled,
  // 兼容字段：从端口列表推导（首个明文端口 / 首个 TLS 端口）
  listenPort: siteForm.portBindings.find((b) => !b.tls)?.port ?? Number(siteForm.listenPort),
  tlsPort: siteForm.portBindings.find((b) => b.tls)?.port ?? Number(siteForm.tlsPort),
  protocols: siteForm.portBindings.length
    ? siteForm.portBindings.some((b) => !b.tls) && siteForm.portBindings.some((b) => b.tls)
      ? 'both'
      : siteForm.portBindings.every((b) => b.tls)
        ? 'https'
        : 'http'
    : siteForm.protocols,
  // v0.10.0 多端口绑定（含每端口证书）
  portBindings: JSON.stringify(siteForm.portBindings.map((b) => ({
    port: Number(b.port), tls: !!b.tls, certificateId: b.certificateId || null,
  }))),
  serverNames: siteForm.serverNames,
  sourcePath: normPrefix(siteForm.sourcePath),
  tls: siteForm.tls,
  certificateId: siteForm.certificateId || null,
  targetScheme: siteForm.targetScheme,
  targetHost: siteForm.targetHost,
  targetPort: Number(siteForm.targetPort),
  targetPath: normPrefix(siteForm.targetPath),
  preserveHost: siteForm.preserveHost,
  identityModuleId: siteForm.identityModuleId || null,
  extraHeaders: siteForm.extraHeaders || '{}',
  orderNo: 100,
  note: siteForm.note || null,
  autoCert: siteForm.autoCert,
  blockExploits: siteForm.blockExploits,
  blockWebsocket: siteForm.blockWebsocket,
  http2: siteForm.http2,
  cacheEnabled: siteForm.cacheEnabled,
  cacheTtl: Number(siteForm.cacheTtl) || 60,
}));

async function submitSite(): Promise<void> {
  if (!siteForm.name.trim() || !siteForm.targetHost.trim()) {
    ElMessage.warning(t('gateway.name') + ' / ' + t('gateway.targetHost'));
    return;
  }
  saving.value = true;
  try {
    // 按证书模式先准备证书（自签/上传同步完成，LE 后台异步签发）
    await resolveSiteCert();
    siteForm.autoCert = false; // 证书已由模式选择器负责，避免服务端重复 provision
    if (editingSiteId.value) {
      await gql(
        `mutation($id: ID!, $input: SiteInput!) { updateSite(id: $id, input: $input) { id } }`,
        { id: editingSiteId.value, input: siteInput.value },
      );
    } else {
      await gql(`mutation($input: SiteInput!) { createSite(input: $input) { id } }`, { input: siteInput.value });
    }
    siteDialog.value = false;
    ElMessage.success(siteCertPending.value ? t('gateway.certPending') : t('gateway.siteSaved'));
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function removeSite(s: Site): Promise<void> {
  try {
    await ElMessageBox.confirm(t('gateway.deleteSiteConfirm').replace('{name}', s.name), t('common.confirm'), {
      type: 'warning',
    });
  } catch {
    return;
  }
  await gql(`mutation($id: ID!) { deleteSite(id: $id) }`, { id: s.id });
  ElMessage.success(t('gateway.siteDeleted'));
  await loadAll();
}

async function toggleSite(s: Site): Promise<void> {
  await gql(`mutation($id: ID!, $enabled: Boolean!) { toggleSite(id: $id, enabled: $enabled) { id } }`, {
    id: s.id,
    enabled: !s.enabled,
  });
  await loadAll();
}

/* ---------------- 快速接入 ---------------- */

const quick = reactive({
  domain: '',
  sourcePath: '',
  targetHost: '',
  targetPort: 443,
  targetScheme: 'https',
  targetPath: '',
  protocols: 'both',
  dnsAccountId: '',
  listenPort: 80,
  tlsPort: 443,
});
const quickOpen = ref(false);

async function runQuick(): Promise<void> {
  if (!quick.domain.trim() || !quick.targetHost.trim()) return;
  busy.value = 'quick';
  try {
    await gql(
      `mutation($domain: String!, $host: String!, $port: Int!, $scheme: String, $dns: String, $listen: Int, $cert: Boolean,
        $source: String, $target: String, $protocols: String, $tlsPort: Int) {
        createSiteFromDomain(domain: $domain, targetHost: $host, targetPort: $port, targetScheme: $scheme,
          dnsAccountId: $dns, listenPort: $listen, issueCert: $cert, sourcePath: $source, targetPath: $target,
          protocols: $protocols, tlsPort: $tlsPort) { id }
      }`,
      {
        domain: quick.domain,
        host: quick.targetHost,
        port: Number(quick.targetPort),
        scheme: quick.targetScheme,
        dns: quick.dnsAccountId || null,
        listen: Number(quick.listenPort),
        cert: true,
        source: normPrefix(quick.sourcePath),
        target: normPrefix(quick.targetPath),
        protocols: quick.protocols,
        tlsPort: Number(quick.tlsPort),
      },
    );
    quickOpen.value = false;
    ElMessage.success(t('gateway.quickDone'));
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = null;
  }
}

/* ---------------- 证书 ---------------- */

const certDialog = ref(false);
const certDetailOpen = ref(false);
const certDetail = ref<CertificateDetail | null>(null);
const certDetailLoading = ref(false);

async function openCertDetail(c: CertificateRow): Promise<void> {
  certDetailOpen.value = true;
  certDetailLoading.value = true;
  certDetail.value = null;
  try {
    const d = await gql<{ certificateDetail: CertificateDetail }>(
      `query($id: ID!) { certificateDetail(id: $id) { id domain altNames provider challenge status keyType autoRenew
        hasKey expiresAt daysLeft lastError subject issuer serialNumber signatureAlgorithm
        validFrom validTo subjectAltNames publicKey chainCount } }`,
      { id: c.id },
    );
    certDetail.value = d.certificateDetail;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    certDetailOpen.value = false;
  } finally {
    certDetailLoading.value = false;
  }
}
const certMode = ref<'acme' | 'self' | 'upload'>('acme');
const certForm = reactive({
  domain: '',
  altNames: '',
  dnsAccountId: '',
  keyType: 'ec-256',
  challenge: 'dns-01',
  certPem: '',
  keyPem: '',
});

/** 主域名或任一 SAN 是通配符 → 只能 DNS-01 */
const certIsWildcard = computed(() => {
  const names = [certForm.domain, ...certForm.altNames.split(',')]
    .map((s) => s.trim())
    .filter(Boolean);
  return names.some((n) => n.startsWith('*.'));
});

watch(certIsWildcard, (wild) => {
  if (wild) certForm.challenge = 'dns-01';
});

function openCertDialog(mode: 'acme' | 'self' | 'upload'): void {
  certMode.value = mode;
  Object.assign(certForm, {
    domain: '',
    altNames: '',
    dnsAccountId: accounts.value[0]?.id ?? '',
    keyType: 'ec-256',
    challenge: 'dns-01',
    certPem: '',
    keyPem: '',
  });
  certDialog.value = true;
}

/** 证书下拉：域名 + 到期日，便于一眼分辨同域名的多张证书 */
function certOptionLabel(c: CertificateRow): string {
  if (!c.expiresAt) return c.domain;
  const d = new Date(c.expiresAt);
  if (Number.isNaN(d.getTime())) return c.domain;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${c.domain} · ${t('gateway.certExpiresAt', { date })}`;
}

async function submitCert(): Promise<void> {
  if (!certForm.domain.trim()) return;
  saving.value = true;
  try {
    if (certMode.value === 'acme') {
      const created = await gql<{ createCertificate: { id: string } }>(
        `mutation($d: String!, $a: String, $acc: String, $kt: String, $ch: String) {
          createCertificate(domain: $d, altNames: $a, dnsAccountId: $acc, keyType: $kt, challenge: $ch) { id }
        }`,
        {
          d: certForm.domain,
          a: certForm.altNames,
          acc: certForm.dnsAccountId || null,
          kt: certForm.keyType,
          ch: certIsWildcard.value ? 'dns-01' : certForm.challenge,
        },
      );
      // 签发耗时较长（DNS 传播），后台跑，前端轮询
      void gql(`mutation($id: ID!) { issueCertificate(id: $id) }`, { id: created.createCertificate.id }).catch(
        () => undefined,
      );
      ElMessage.success(t('gateway.certIssued'));
    } else if (certMode.value === 'self') {
      await gql(`mutation($d: String!, $a: String) { createSelfSignedCert(domain: $d, altNames: $a) { id } }`, {
        d: certForm.domain,
        a: certForm.altNames || null,
      });
      ElMessage.success(t('common.saved'));
    } else {
      await gql(
        `mutation($d: String!, $c: String!, $k: String!, $a: String) { uploadCertificate(domain: $d, certPem: $c, keyPem: $k, altNames: $a) { id } }`,
        { d: certForm.domain, c: certForm.certPem, k: certForm.keyPem, a: certForm.altNames || null },
      );
      ElMessage.success(t('common.saved'));
    }
    certDialog.value = false;
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function issueCert(c: CertificateRow): Promise<void> {
  busy.value = c.id;
  try {
    await gql(`mutation($id: ID!) { issueCertificate(id: $id) }`, { id: c.id });
    ElMessage.success(t('gateway.certIssued'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = null;
    await loadAll();
  }
}

async function removeCert(c: CertificateRow): Promise<void> {
  try {
    await ElMessageBox.confirm(t('gateway.certDeleteConfirm').replace('{domain}', c.domain), t('common.confirm'), {
      type: 'warning',
    });
  } catch {
    return;
  }
  await gql(`mutation($id: ID!) { deleteCertificate(id: $id) }`, { id: c.id });
  await loadAll();
}

/* ---------------- DNS 账号 ---------------- */

const dnsOpen = ref(false);
const dnsForm = reactive({ id: '', name: '', apiToken: '', zoneId: '', autoDns: true, publicIp: '', domain: '' });

function openDns(a?: DnsAccount): void {
  Object.assign(dnsForm, {
    id: a?.id ?? '',
    name: a?.name ?? 'Cloudflare',
    apiToken: '',
    zoneId: a?.zoneId ?? '',
    autoDns: a?.autoDns ?? true,
    publicIp: a?.publicIp ?? '',
    domain: '',
  });
  dnsOpen.value = true;
}

async function testDns(): Promise<void> {
  if (!dnsForm.apiToken.trim()) return;
  busy.value = 'dns-test';
  try {
    const r = await gql<{ testDnsToken: string[] }>(`mutation($t: String!) { testDnsToken(apiToken: $t) }`, {
      t: dnsForm.apiToken,
    });
    ElMessage.success(t('gateway.dnsTestOk').replace('{n}', String(r.testDnsToken.length)));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    busy.value = null;
  }
}

async function detectIp(): Promise<void> {
  try {
    const r = await gql<{ detectPublicIp: string }>(`mutation { detectPublicIp }`);
    if (r.detectPublicIp) dnsForm.publicIp = r.detectPublicIp;
  } catch {
    /* 忽略 */
  }
}

async function saveDns(): Promise<void> {
  saving.value = true;
  try {
    await gql(
      `mutation($id: String, $name: String, $token: String, $zone: String, $auto: Boolean, $ip: String, $domain: String) {
        saveDnsAccount(id: $id, name: $name, apiToken: $token, zoneId: $zone, autoDns: $auto, publicIp: $ip, domain: $domain) { id }
      }`,
      {
        id: dnsForm.id || null,
        name: dnsForm.name,
        token: dnsForm.apiToken || null,
        zone: dnsForm.zoneId,
        auto: dnsForm.autoDns,
        ip: dnsForm.publicIp,
        domain: dnsForm.domain || null,
      },
    );
    dnsOpen.value = false;
    ElMessage.success(t('common.saved'));
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function removeDns(a: DnsAccount): Promise<void> {
  await gql(`mutation($id: ID!) { deleteDnsAccount(id: $id) }`, { id: a.id });
  await loadAll();
}

/* ---------------- DNS 记录（v0.9.5 恢复记录列表；CF Workers 识别） ---------------- */

const recAccountId = ref('');
const recZoneId = ref('');
const zones = ref<DnsZone[]>([]);
const records = ref<DnsRecord[]>([]);
const recordsLoading = ref(false);
const zonesLoading = ref(false);
const recBusyId = ref<string | null>(null);

/** 只有这三类记录支持橙色云代理 */
const PROXYABLE = new Set(['A', 'AAAA', 'CNAME']);
const REC_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA'];
const TTL_OPTIONS: Array<{ value: number; labelKey: string }> = [
  { value: 1, labelKey: 'dns.ttlAuto' },
  { value: 60, labelKey: 'dns.ttl60' },
  { value: 300, labelKey: 'dns.ttl300' },
  { value: 3600, labelKey: 'dns.ttl3600' },
  { value: 86400, labelKey: 'dns.ttl86400' },
];

function canProxy(type: string): boolean {
  return PROXYABLE.has(String(type ?? '').toUpperCase());
}

function recTypeClass(type: string): string {
  return dnsTypeClass(type);
}

function recTtlLabel(ttl: number): string {
  return dnsTtlLabel(ttl, t('dns.ttlAuto'));
}

async function loadRecZones(): Promise<void> {
  zones.value = [];
  recZoneId.value = '';
  if (!recAccountId.value) return;
  zonesLoading.value = true;
  try {
    zones.value = await fetchDnsZones(recAccountId.value);
    const preferred = accounts.value.find((a) => a.id === recAccountId.value)?.zoneId ?? '';
    const hit = zones.value.find((z) => z.id === preferred) ?? zones.value[0];
    recZoneId.value = hit?.id ?? '';
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('dns.loadFailed'));
  } finally {
    zonesLoading.value = false;
  }
}

async function loadRecords(): Promise<void> {
  if (!recAccountId.value || !recZoneId.value) {
    records.value = [];
    return;
  }
  recordsLoading.value = true;
  try {
    records.value = await fetchDnsRecords(recAccountId.value, recZoneId.value);
  } catch (e) {
    records.value = [];
    ElMessage.error(e instanceof Error ? e.message : t('dns.loadFailed'));
  } finally {
    recordsLoading.value = false;
  }
}

watch(recAccountId, async () => {
  const prevZone = recZoneId.value;
  await loadRecZones();
  // zoneId 未变化时 watcher 不触发，手动刷一次保证记录更新
  if (recZoneId.value === prevZone) await loadRecords();
});
watch(recZoneId, loadRecords);

/* 记录新增 / 编辑 / 删除 */
const recDialog = ref(false);
const recEditingId = ref<string | null>(null);
const recForm = reactive({ type: 'A', name: '', content: '', ttl: 1, proxied: false });

function openRecCreate(): void {
  if (!recZoneId.value) {
    ElMessage.warning(t('dns.noZone'));
    return;
  }
  recEditingId.value = null;
  Object.assign(recForm, { type: 'A', name: '', content: '', ttl: 1, proxied: false });
  recDialog.value = true;
}

function openRecEdit(row: DnsRecord): void {
  recEditingId.value = row.id;
  Object.assign(recForm, {
    type: row.type,
    name: row.name,
    content: row.content,
    ttl: TTL_OPTIONS.some((o) => o.value === row.ttl) ? row.ttl : 300,
    proxied: row.proxied,
  });
  recDialog.value = true;
}

// 类型切到不支持代理时强制关闭代理开关，避免提交被 CF 拒绝
watch(
  () => recForm.type,
  (type) => {
    if (!canProxy(type)) recForm.proxied = false;
  },
);

async function submitRec(): Promise<void> {
  if (!recAccountId.value || !recZoneId.value) return;
  if (!recForm.name.trim()) {
    ElMessage.warning(t('dns.name'));
    return;
  }
  recordsLoading.value = true;
  try {
    await upsertDnsRecord(recAccountId.value, recZoneId.value, {
      id: recEditingId.value,
      type: recForm.type,
      name: recForm.name.trim(),
      content: recForm.content.trim(),
      ttl: recForm.ttl,
      proxied: canProxy(recForm.type) ? recForm.proxied : false,
    });
    recDialog.value = false;
    ElMessage.success(t('dns.saved'));
    await loadRecords();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    recordsLoading.value = false;
  }
}

/** 一键切换代理开关：直接 PUT 同一条记录 */
async function toggleRecProxy(row: DnsRecord): Promise<void> {
  if (!recAccountId.value || !recZoneId.value || !canProxy(row.type)) return;
  recBusyId.value = row.id;
  try {
    const updated = await upsertDnsRecord(recAccountId.value, recZoneId.value, {
      id: row.id,
      type: row.type,
      name: row.name,
      content: row.content,
      ttl: row.ttl,
      proxied: !row.proxied,
    });
    row.proxied = updated.proxied;
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    await loadRecords();
  } finally {
    recBusyId.value = null;
  }
}

async function removeRec(row: DnsRecord): Promise<void> {
  try {
    await ElMessageBox.confirm(t('dns.deleteConfirm', { name: row.name }), t('common.confirm'), {
      type: 'warning',
      confirmButtonText: t('common.delete'),
      cancelButtonText: t('common.cancel'),
    });
  } catch {
    return;
  }
  recBusyId.value = row.id;
  try {
    await deleteDnsRecord(recAccountId.value, recZoneId.value, row.id);
    ElMessage.success(t('dns.deleteDone'));
    await loadRecords();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    recBusyId.value = null;
  }
}

/* ---------------- 身份模块 ---------------- */

const modDialog = ref(false);
const editingModId = ref<string | null>(null);
const modForm = reactive({ name: '', kind: 'boeyu', config: '{}', enabled: true, note: '', siteIds: [] as string[] });

function openMod(m?: IdentityModule): void {
  editingModId.value = m?.id ?? null;
  Object.assign(modForm, {
    name: m?.name ?? '',
    kind: m?.kind ?? 'boeyu',
    config: m?.config ?? '{}',
    enabled: m?.enabled ?? true,
    note: m?.note ?? '',
    siteIds: m?.siteIds ?? [],
  });
  modDialog.value = true;
}

async function submitMod(): Promise<void> {
  saving.value = true;
  try {
    let id = editingModId.value;
    if (id) {
      await gql(
        `mutation($id: ID!, $name: String, $kind: String, $config: String, $enabled: Boolean, $note: String) {
          updateIdentityModule(id: $id, name: $name, kind: $kind, config: $config, enabled: $enabled, note: $note) { id }
        }`,
        { id, name: modForm.name, kind: modForm.kind, config: modForm.config, enabled: modForm.enabled, note: modForm.note },
      );
    } else {
      const r = await gql<{ createIdentityModule: { id: string } }>(
        `mutation($name: String!, $kind: String!, $config: String, $note: String) {
          createIdentityModule(name: $name, kind: $kind, config: $config, note: $note) { id }
        }`,
        { name: modForm.name, kind: modForm.kind, config: modForm.config, note: modForm.note },
      );
      id = r.createIdentityModule.id;
    }
    await gql(`mutation($id: ID!, $sites: [String!]!) { setIdentityModuleScope(id: $id, siteIds: $sites) }`, {
      id,
      sites: modForm.siteIds,
    });
    modDialog.value = false;
    ElMessage.success(t('gateway.moduleSaved'));
    await loadAll();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

async function removeMod(m: IdentityModule): Promise<void> {
  try {
    await ElMessageBox.confirm(t('gateway.moduleDeleteConfirm').replace('{name}', m.name), t('common.confirm'), {
      type: 'warning',
    });
  } catch {
    return;
  }
  await gql(`mutation($id: ID!) { deleteIdentityModule(id: $id) }`, { id: m.id });
  await loadAll();
}

/* ---------------- 加载 ---------------- */

function siteName(id: string | null): string {
  if (!id) return '—';
  return sites.value.find((s) => s.id === id)?.name ?? '—';
}

/** 站点表里显示身份模块名（不是站点名） */
function moduleName(id: string | null): string {
  if (!id) return '—';
  return modules.value.find((m) => m.id === id)?.name ?? '—';
}

function certLabel(id: string | null): string {
  if (!id) return '—';
  const c = certs.value.find((x) => x.id === id);
  return c ? c.domain : '—';
}

/** 入站 -> 上游 的路径映射，一行看懂 */
function mappingOf(s: Site): string {
  const host = (s.serverNames || '*').split(',')[0].trim() || '*';
  const inPrefix = s.sourcePath || '';
  const outDefault = s.targetScheme === 'https' ? 443 : 80;
  const port = s.targetPort === outDefault ? '' : `:${s.targetPort}`;
  const out = `${s.targetScheme}://${s.targetHost}${port}${s.targetPath || ''}`;
  return `${host}${inPrefix}/…  →  ${out}/…`;
}

function protocolLabel(s: Site): string {
  if (s.protocols === 'both') return 'HTTP + HTTPS';
  if (s.protocols === 'http') return 'HTTP';
  if (s.protocols === 'https') return 'HTTPS';
  return s.tls ? 'HTTPS' : 'HTTP';
}

async function loadAll(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{
      sites: Site[];
      certificates: CertificateRow[];
      dnsAccounts: DnsAccount[];
      identityModules: IdentityModule[];
      ports: PortStatus[];
    }>(`query { sites { ${SITE_FIELDS} } certificates { ${CERT_FIELDS} } dnsAccounts { ${DNS_FIELDS} }
      identityModules { ${MODULE_FIELDS} } ports { port tls sites console listening error protocol declared note } }`);
    sites.value = data.sites;
    certs.value = data.certificates;
    accounts.value = data.dnsAccounts;
    modules.value = data.identityModules;
    ports.value = data.ports;
    // DNS 记录浏览默认选第一个账号（v0.9.5 记录列表恢复）
    if (!recAccountId.value && accounts.value.length > 0) {
      recAccountId.value = accounts.value[0].id;
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

onMounted(loadAll);

const certProviderLabel = computed(() => (p: string) => (p === 'letsencrypt' ? "Let's Encrypt" : p === 'selfsigned' ? 'Self-signed' : 'Manual'));
</script>

<template>
  <div>
    <PageHeader :title="t('gateway.title')" :subtitle="t('gateway.subtitle')">
      <el-button :loading="loading" @click="loadAll"><span class="btn-ico"><LucideIcon name="refresh-cw" :size="14" /></span>{{ t('common.refresh') }}</el-button>
    </PageHeader>

    <el-tabs v-model="tab" class="tabs">
      <!-- ============ 站点 ============ -->
      <el-tab-pane :label="t('gateway.tabSites')" name="sites">
        <div class="bar">
          <el-button type="primary" @click="openCreateSite"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.newSite') }}</el-button>
          <el-button @click="quickOpen = true">{{ t('gateway.quickTitle') }}</el-button>
        </div>

        <!-- 移动端：卡片列表，避免宽表格被迫左右滑动 -->
        <div v-if="isMobile" class="site-cards" v-loading="loading">
          <div v-for="row in sites" :key="row.id" class="site-card" :class="{ off: !row.enabled }">
            <div class="sc-head">
              <div class="sc-title">
                <span class="cell-name">{{ row.name }}</span>
                <span class="mono small muted">{{ row.serverNames || t('gateway.allDomains') }}</span>
              </div>
              <el-switch :model-value="row.enabled" size="small" @change="toggleSite(row)" />
            </div>
            <div class="sc-map mono">{{ mappingOf(row) }}</div>
            <div class="sc-tags">
              <span class="tag tag-info">{{ protocolLabel(row) }}</span>
              <span class="tag" :class="row.tls ? 'tag-ok' : ''">{{ row.tls ? 'TLS' : 'PLAIN' }}</span>
              <span v-if="row.identityModuleId" class="tag">{{ moduleName(row.identityModuleId) }}</span>
            </div>
            <div class="sc-actions">
              <el-button size="small" @click="openEditSite(row)">{{ t('common.edit') }}</el-button>
              <el-button size="small" type="danger" plain @click="removeSite(row)">{{ t('common.delete') }}</el-button>
            </div>
          </div>
          <div v-if="sites.length === 0" class="empty muted">{{ t('gateway.noSite') }}</div>
        </div>

        <div v-else class="table-card">
          <el-table :data="sites" v-loading="loading" size="small" style="width: 100%">
            <el-table-column :label="t('gateway.name')" min-width="150">
              <template #default="{ row }">
                <div class="cell-name">{{ row.name }}</div>
                <div class="mono small muted">{{ row.serverNames || t('gateway.allDomains') }}</div>
              </template>
            </el-table-column>
            <el-table-column :label="t('gateway.mapping')" min-width="260">
              <template #default="{ row }">
                <div class="mono small map-line">{{ mappingOf(row) }}</div>
              </template>
            </el-table-column>
            <el-table-column :label="t('gateway.protocols')" width="130">
              <template #default="{ row }">
                <span class="tag tag-info">{{ protocolLabel(row) }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('gateway.identityModule')" min-width="110">
              <template #default="{ row }">{{ moduleName(row.identityModuleId) }}</template>
            </el-table-column>
            <el-table-column :label="t('gateway.enabled')" width="74">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" size="small" @change="toggleSite(row)" />
              </template>
            </el-table-column>
            <el-table-column :label="t('common.actions')" width="130" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" @click="openEditSite(row)">{{ t('common.edit') }}</el-button>
                <el-button link type="danger" @click="removeSite(row)">{{ t('common.delete') }}</el-button>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- ============ 证书 ============ -->
      <el-tab-pane :label="t('gateway.tabCerts')" name="certs">
        <div class="bar">
          <el-button type="primary" @click="openCertDialog('acme')"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.newCert') }}</el-button>
          <el-button @click="openCertDialog('self')">{{ t('gateway.certSelfSigned') }}</el-button>
          <el-button @click="openCertDialog('upload')">{{ t('gateway.certUpload') }}</el-button>
          <el-button @click="openDns()">{{ t('gateway.dnsAccount') }}</el-button>
        </div>

        <div class="dns-line" v-if="accounts.length">
          <span class="muted small">{{ t('gateway.dnsAccount') }}:</span>
          <span v-for="a in accounts" :key="a.id" class="dns-chip" @click="openDns(a)">
            {{ a.name }} · {{ a.apiTokenMasked }}
            <i class="del" @click.stop="removeDns(a)">×</i>
          </span>
        </div>

        <div class="table-card">
          <el-table :data="certs" v-loading="loading" size="small" style="width: 100%">
            <el-table-column :label="t('gateway.certDomain')" min-width="200">
              <template #default="{ row }">
                <div class="cell-name mono">{{ row.domain }}</div>
                <div class="small muted" v-if="row.altNames">{{ row.altNames }}</div>
                <div v-if="row.hasKey === false" class="small bad">{{ t('gateway.certNoKey') }}</div>
              </template>
            </el-table-column>
            <el-table-column :label="t('gateway.certProvider')" width="130">
              <template #default="{ row }">{{ certProviderLabel(row.provider) }}</template>
            </el-table-column>
            <el-table-column :label="t('gateway.certStatus')" width="120">
              <template #default="{ row }">
                <span class="tag" :class="row.status === 'active' ? 'tag-ok' : row.status === 'error' ? 'tag-bad' : 'tag-info'">
                  {{ row.status }}
                </span>
              </template>
            </el-table-column>
            <el-table-column :label="t('gateway.certExpires')" min-width="150">
              <template #default="{ row }">
                <span v-if="row.daysLeft === null" class="muted">—</span>
                <span v-else-if="row.daysLeft < 0" class="bad">{{ t('gateway.certDaysExpired') }}</span>
                <span v-else :class="{ warn: row.daysLeft < 20 }">{{ t('gateway.certDaysLeft').replace('{n}', String(row.daysLeft)) }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('common.actions')" width="210" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" @click="openCertDetail(row)">{{ t('gateway.certDetail') }}</el-button>
                <el-button v-if="row.provider === 'letsencrypt'" link type="primary" :loading="busy === row.id" @click="issueCert(row)">
                  {{ t('gateway.certIssue') }}
                </el-button>
                <el-button link type="danger" @click="removeCert(row)">{{ t('common.delete') }}</el-button>
              </template>
            </el-table-column>
          </el-table>
        </div>
        <div v-if="certs.length === 0" class="empty muted">{{ t('common.empty') }}</div>
      </el-tab-pane>

      <!-- ============ 身份模块 ============ -->
      <el-tab-pane :label="t('gateway.tabModules')" name="modules">
        <div class="bar">
          <el-button type="primary" @click="openMod()"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('common.edit') }}</el-button>
        </div>
        <div class="table-card">
          <el-table :data="modules" v-loading="loading" size="small" style="width: 100%">
            <el-table-column :label="t('gateway.moduleName')" min-width="160" prop="name" />
            <el-table-column :label="t('gateway.moduleKind')" width="130">
              <template #default="{ row }">{{ t('gateway.kind' + row.kind.charAt(0).toUpperCase() + row.kind.slice(1)) }}</template>
            </el-table-column>
            <el-table-column :label="t('gateway.moduleScope')" min-width="220">
              <template #default="{ row }">
                <span v-if="row.siteIds.length === 0" class="muted">—</span>
                <span v-for="sid in row.siteIds" :key="sid" class="tag tag-info scope-tag">{{ siteName(sid) }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('gateway.enabled')" width="80">
              <template #default="{ row }">
                <span class="tag" :class="row.enabled ? 'tag-ok' : ''">{{ row.enabled ? t('common.yes') : t('common.no') }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('common.actions')" width="150" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" @click="openMod(row)">{{ t('common.edit') }}</el-button>
                <el-button link type="danger" @click="removeMod(row)">{{ t('common.delete') }}</el-button>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- ============ 端口（原 /gateway/ports 独立页下沉，F10.1） ============ -->
      <el-tab-pane :label="t('nav.gatewayPorts')" name="ports">
        <div class="ports">
          <div v-for="p in ports" :key="p.port" class="port" :class="{ off: !p.listening }">
            <div class="port-num mono">{{ p.port }}</div>
            <div class="port-meta">
              <span class="tag" :class="p.tls ? 'tag-ok' : ''">{{ p.tls ? 'HTTPS' : 'HTTP' }}</span>
              <!-- v2.0.0-a14：入站协议标签（http / socks5 / transparent） -->
              <span v-if="p.protocol && p.protocol !== 'http'" class="tag tag-bad">{{ t('gateway.protocol.' + p.protocol) }}</span>
              <span v-if="p.console" class="tag tag-info">{{ t('gateway.portConsole') }}</span>
              <span class="muted">{{ p.sites }} {{ t('gateway.portSites') }}</span>
              <el-button v-if="p.declared" size="small" type="danger" link @click="removePort(p.port)">{{ t('common.delete') }}</el-button>
            </div>
            <div v-if="p.note" class="muted small">{{ p.note }}</div>
            <div v-if="p.error" class="port-err">{{ p.error }}</div>
          </div>
          <div v-if="ports.length === 0" class="muted small">{{ t('common.loading') }}</div>
        </div>
        <!-- v2.0.0-a14：手工端口（支持入站协议 http / socks5 / transparent） -->
        <div class="port-add">
          <el-input v-model.number="portDraft.port" :placeholder="t('gateway.portPlaceholder')" type="number" size="small" style="width: 110px" />
          <el-select v-model="portDraft.protocol" size="small" style="width: 130px">
            <el-option value="http" :label="t('gateway.protocolHttp')" />
            <el-option value="socks5" :label="t('gateway.protocol.socks5')" />
            <el-option value="transparent" :label="t('gateway.protocol.transparent')" />
          </el-select>
          <el-input v-model="portDraft.note" :placeholder="t('gateway.portNotePlaceholder')" size="small" style="max-width: 200px" />
          <el-button size="small" type="primary" @click="savePort">{{ t('gateway.portAdd') }}</el-button>
        </div>
        <p class="hint">{{ t('gateway.portsHint') }} {{ t('gateway.portsProtocolHint') }}</p>
      </el-tab-pane>

      <!-- ============ DNS 账号（原 /gateway/dns 独立页下沉，F10.1） ============ -->
      <el-tab-pane :label="t('nav.gatewayDns')" name="dns">
        <div class="bar">
          <el-button type="primary" @click="openDns()"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.dnsAccount') }}</el-button>
        </div>
        <div v-if="accounts.length === 0" class="empty muted">{{ t('gateway.noDnsAccount') }}</div>
        <div class="dns-cards">
          <div v-for="a in accounts" :key="a.id" class="dns-card">
            <div class="dns-head">
              <span class="dns-name">{{ a.name }}</span>
              <span class="mono muted small">{{ a.apiTokenMasked }}</span>
            </div>
            <div class="dns-meta mono small muted">
              <span v-if="a.zoneId">zone: {{ a.zoneId }}</span>
              <span v-if="a.publicIp">ip: {{ a.publicIp }}</span>
              <span :class="a.autoDns ? 'ok' : ''">{{ a.autoDns ? t('gateway.dnsAutoOn') : t('gateway.dnsAutoOff') }}</span>
            </div>
            <div class="dns-actions">
              <el-button size="small" @click="openDns(a)">{{ t('common.edit') }}</el-button>
              <el-button size="small" type="danger" plain @click="removeDns(a)">{{ t('common.delete') }}</el-button>
            </div>
          </div>
        </div>
        <p class="hint">{{ t('gateway.dnsHint') }}</p>

        <!-- v0.9.5 记录列表恢复（原 DnsView 下沉）：账号 / Zone 联动 + 记录表 -->
        <template v-if="accounts.length > 0">
          <div class="rec-section-title">{{ t('dns.title') }}</div>
          <div class="rec-selector">
            <el-select v-model="recAccountId" class="rec-sel" :placeholder="t('dns.account')">
              <el-option v-for="a in accounts" :key="a.id" :label="`${a.name} · ${a.apiTokenMasked}`" :value="a.id" />
            </el-select>
            <el-select
              v-model="recZoneId"
              class="rec-sel"
              :placeholder="zonesLoading ? t('dns.loadingZones') : t('dns.zone')"
              :loading="zonesLoading"
            >
              <el-option v-for="z in zones" :key="z.id" :label="z.name" :value="z.id" />
            </el-select>
            <el-button type="primary" :disabled="!recZoneId" @click="openRecCreate"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>
              {{ t('dns.newRecord') }}
            </el-button>
            <span class="pill">{{ t('dns.total', { n: records.length }) }}</span>
          </div>

          <!-- 移动端卡片 -->
          <div v-if="isMobile" class="rec-cards" v-loading="recordsLoading">
            <div v-for="row in records" :key="row.id" class="rec-card">
              <div class="rec-head">
                <span class="type-tag" :class="recTypeClass(row.type)">{{ row.type }}</span>
                <span class="mono rec-name">{{ row.name }}</span>
              </div>
              <div class="mono rec-content">
                <!-- CF Workers 自定义域名：AAAA + 100::/100::1 + proxied → 徽标，不展示占位值 -->
                <el-tooltip v-if="isCfWorkersRecord(row)" :content="row.content" placement="top">
                  <span class="tag tag-info workers-tag">{{ t('dns.workersDomain') }}</span>
                </el-tooltip>
                <template v-else>{{ row.content }}</template>
              </div>
              <div class="rec-foot">
                <span class="muted small">{{ t('dns.ttl') }} · {{ recTtlLabel(row.ttl) }}</span>
                <span class="rec-actions">
                  <el-button size="small" @click="openRecEdit(row)">{{ t('common.edit') }}</el-button>
                  <el-button size="small" type="danger" plain :loading="recBusyId === row.id" @click="removeRec(row)">
                    {{ t('common.delete') }}
                  </el-button>
                </span>
              </div>
            </div>
            <div v-if="records.length === 0 && !recordsLoading" class="empty muted">{{ t('dns.noRecords') }}</div>
          </div>

          <!-- 桌面表格 -->
          <div v-else class="table-card">
            <el-table :data="records" v-loading="recordsLoading" size="small" style="width: 100%">
              <el-table-column :label="t('dns.type')" width="96">
                <template #default="{ row }">
                  <span class="type-tag" :class="recTypeClass(row.type)">{{ row.type }}</span>
                </template>
              </el-table-column>
              <el-table-column :label="t('dns.name')" min-width="180">
                <template #default="{ row }">
                  <span class="mono">{{ row.name }}</span>
                </template>
              </el-table-column>
              <el-table-column :label="t('dns.pointTo')" min-width="220">
                <template #default="{ row }">
                  <!-- CF Workers 自定义域名：显示徽标，tooltip 保留原始占位值 -->
                  <el-tooltip v-if="isCfWorkersRecord(row)" :content="row.content" placement="top">
                    <span class="tag tag-info workers-tag">{{ t('dns.workersDomain') }}</span>
                  </el-tooltip>
                  <span v-else class="mono content-cell">{{ row.content }}</span>
                </template>
              </el-table-column>
              <el-table-column :label="t('dns.ttl')" width="90">
                <template #default="{ row }">
                  <span class="muted">{{ recTtlLabel(row.ttl) }}</span>
                </template>
              </el-table-column>
              <el-table-column :label="t('dns.proxied')" width="90">
                <template #default="{ row }">
                  <span class="tag" :class="row.proxied ? 'tag-ok' : ''">{{ row.proxied ? t('dns.proxiedOn') : t('dns.proxiedOff') }}</span>
                </template>
              </el-table-column>
              <el-table-column :label="t('common.actions')" width="130" fixed="right">
                <template #default="{ row }">
                  <el-button link type="primary" @click="openRecEdit(row)">{{ t('common.edit') }}</el-button>
                  <el-button link type="danger" :loading="recBusyId === row.id" @click="removeRec(row)">
                    {{ t('common.delete') }}
                  </el-button>
                </template>
              </el-table-column>
            </el-table>
            <div v-if="records.length === 0 && !recordsLoading" class="empty muted">{{ t('dns.noRecords') }}</div>
          </div>
        </template>
      </el-tab-pane>
    </el-tabs>

    <!-- ============ 站点弹窗 ============ -->
    <el-dialog
      v-model="siteDialog"
      class="site-dialog"
      :width="isMobile ? '96%' : '660px'"
      :title="editingSiteId ? t('gateway.editSite') : t('gateway.newSite')"
      append-to-body
      :close-on-click-modal="false"
    >
      <el-form label-position="top" class="form dlg-form">
        <div class="grid-2">
          <el-form-item :label="t('gateway.name')"><el-input v-model="siteForm.name" /></el-form-item>
          <el-form-item :label="t('gateway.enabled')">
            <el-switch v-model="siteForm.enabled" />
          </el-form-item>
        </div>

        <el-form-item :label="t('gateway.serverNames')">
          <el-input v-model="siteForm.serverNames" placeholder="hello.example.com, www.hello.example.com" />
          <div class="hint">{{ t('gateway.serverNamesHint') }}</div>
        </el-form-item>

        <!-- v0.10.0 G9：删除协议模式，直接给出 HTTP/HTTPS 端口列表 + 加号；HTTPS 每项可选证书 -->
        <div class="sec-label">{{ t('gateway.portBindings') }}</div>
        <div class="port-bindings">
          <div v-for="(b, i) in siteForm.portBindings" :key="i" class="port-binding-row">
            <el-select v-model="b.tls" class="port-kind" size="small">
              <el-option :label="t('gateway.portHttp')" :value="false" />
              <el-option :label="t('gateway.portHttps')" :value="true" />
            </el-select>
            <el-input-number v-model="b.port" :min="1" :max="65535" controls-position="right" size="small" class="port-num" />
            <el-select
              v-if="b.tls"
              v-model="b.certificateId"
              size="small"
              class="port-cert"
              clearable
              :placeholder="t('gateway.portCertDefault')"
            >
              <el-option v-for="c in certs" :key="c.id" :label="c.domain" :value="c.id" />
            </el-select>
            <span v-else class="port-no-cert">{{ t('gateway.portPlaintext') }}</span>
            <button class="btn btn--sm btn--danger" type="button" @click="removePortBinding(i)">×</button>
          </div>
          <div class="port-add-row">
            <button class="btn btn--sm" type="button" @click="addPortBinding(false)">+ {{ t('gateway.addHttpPort') }}</button>
            <button class="btn btn--sm" type="button" @click="addPortBinding(true)">+ {{ t('gateway.addHttpsPort') }}</button>
          </div>
          <div class="hint">{{ t('gateway.portBindingsHint') }}</div>
        </div>

        <el-form-item :label="t('gateway.sourcePath')">
          <el-input v-model="siteForm.sourcePath" class="mono" placeholder="/fzsz" />
          <div class="hint">{{ t('gateway.sourcePathHint') }}</div>
        </el-form-item>

        <div class="sec-label">{{ t('gateway.upstream') }}</div>
        <div class="grid-3">
          <el-form-item :label="t('gateway.targetScheme')">
            <el-select v-model="siteForm.targetScheme" style="width: 100%">
              <el-option label="https" value="https" />
              <el-option label="http" value="http" />
            </el-select>
          </el-form-item>
          <el-form-item :label="t('gateway.targetHost')"><el-input v-model="siteForm.targetHost" /></el-form-item>
          <el-form-item :label="t('gateway.targetPort')">
            <el-input-number v-model="siteForm.targetPort" :min="1" :max="65535" controls-position="right" style="width: 100%" />
          </el-form-item>
        </div>

        <el-form-item :label="t('gateway.targetPathLabel')">
          <el-input v-model="siteForm.targetPath" class="mono" placeholder="/boeyuLogs" />
          <div class="hint">{{ t('gateway.targetPathHint') }}</div>
        </el-form-item>

        <div class="map-preview mono">{{ mappingPreview }}</div>

        <div class="sec-label">{{ t('gateway.certSection') }}</div>
        <el-radio-group v-model="siteCertMode" class="proto-group cert-mode-group">
          <el-radio-button value="existing">{{ t('gateway.certModeExisting') }}</el-radio-button>
          <el-radio-button value="le-dns">{{ t('gateway.certModeLeDns') }}</el-radio-button>
          <el-radio-button value="le-http">{{ t('gateway.certModeLeHttp') }}</el-radio-button>
          <el-radio-button value="self">{{ t('gateway.certModeSelf') }}</el-radio-button>
          <el-radio-button value="upload">{{ t('gateway.certModeUpload') }}</el-radio-button>
        </el-radio-group>

        <div v-if="siteCertMode === 'existing'" class="grid-2">
          <el-form-item :label="t('gateway.certificate')">
            <el-select v-model="siteForm.certificateId" clearable style="width: 100%" :placeholder="t('gateway.certPick')">
              <el-option v-for="c in certs" :key="c.id" :label="certOptionLabel(c)" :value="c.id" />
            </el-select>
            <div v-if="certs.length === 0" class="hint">
              {{ t('gateway.certNone') }} ·
              <a href="#" @click.prevent="tab = 'certs'">{{ t('gateway.tabCerts') }}</a>
            </div>
          </el-form-item>
        </div>
        <el-form-item v-else-if="siteCertMode === 'le-dns'" :label="t('gateway.dnsAccount')">
          <el-select
            v-model="siteCert.dnsAccountId"
            style="width: 100%"
            :placeholder="accounts.length ? t('gateway.certPickDns') : t('gateway.cfMissing')"
          >
            <el-option v-for="a in accounts" :key="a.id" :label="a.name" :value="a.id" />
          </el-select>
          <div v-if="accounts.length === 0" class="hint">
            {{ t('gateway.cfMissing') }} ·
            <a href="#" @click.prevent="tab = 'dns'">{{ t('gateway.goCf') }}</a>
          </div>
          <div class="hint">{{ t('gateway.certModeLeDnsHint') }}</div>
        </el-form-item>
        <div v-else-if="siteCertMode === 'le-http'" class="cert-mode-body">
          <div class="hint">{{ t('gateway.certModeLeHttpHint') }}</div>
          <div v-if="siteIsWildcard" class="hint warn">{{ t('gateway.wildcardForceDns') }}</div>
        </div>
        <div v-else-if="siteCertMode === 'self'" class="cert-mode-body">
          <div class="hint">{{ t('gateway.certModeSelfHint') }}</div>
        </div>
        <template v-else>
          <el-form-item :label="t('gateway.certPem')">
            <el-input v-model="siteCert.certPem" type="textarea" :rows="5" class="mono" />
          </el-form-item>
          <el-form-item :label="t('gateway.certKeyPem')">
            <el-input v-model="siteCert.keyPem" type="textarea" :rows="5" class="mono" />
          </el-form-item>
        </template>

        <el-form-item :label="t('gateway.identityModule')">
          <el-select v-model="siteForm.identityModuleId" clearable style="width: 100%">
            <el-option v-for="m in modules" :key="m.id" :label="m.name" :value="m.id" />
          </el-select>
        </el-form-item>

        <el-form-item :label="t('gateway.extraHeaders')">
          <el-input v-model="siteForm.extraHeaders" class="mono" placeholder='{"X-Foo":"bar"}' />
        </el-form-item>

        <!-- 网络选项：4 个开关 + 缓存 TTL，折叠以免弹窗过长 -->
        <el-collapse class="net-collapse">
          <el-collapse-item name="net">
            <template #title>
              <span class="net-title">{{ t('gateway.networkOptions') }}</span>
            </template>
            <div class="net-grid">
              <div class="net-item">
                <el-switch v-model="siteForm.blockExploits" size="small" />
                <div class="net-text">
                  <div class="net-name">{{ t('gateway.blockExploits') }}</div>
                  <div class="hint">{{ t('gateway.blockExploitsHint') }}</div>
                </div>
              </div>

              <!--
                v0.11.8：HTTP/2 与 WebSocket 两个开关下架。
                它们此前只是「存库 + 打一条 warn」——运行时既不协商 HTTP/2，也不代理 WS 升级，
                却挂着「需重启生效」的标签，让人以为重启就有了。这比不提供更糟。
                改成一行只读的能力说明，字段仍保留在 payload 里以兼容旧数据。
              -->
              <div class="net-item net-item--readonly">
                <LucideIcon name="info" :size="15" />
                <div class="net-text">
                  <div class="net-name">{{ t('gateway.capabilityTitle') }}</div>
                  <div class="hint">{{ t('gateway.capabilityHint') }}</div>
                </div>
              </div>

              <div class="net-item">
                <el-switch v-model="siteForm.cacheEnabled" size="small" />
                <div class="net-text">
                  <div class="net-name">{{ t('gateway.cacheEnabled') }}</div>
                  <div class="hint">{{ t('gateway.cacheEnabledHint') }}</div>
                  <div v-if="siteForm.cacheEnabled" class="ttl-row">
                    <el-input-number
                      v-model="siteForm.cacheTtl"
                      :min="1"
                      :max="86400"
                      size="small"
                      controls-position="right"
                      style="width: 120px"
                    />
                    <span class="muted small">{{ t('gateway.cacheTtl') }}</span>
                    <span class="muted small">{{ t('gateway.cacheTtlHint') }}</span>
                  </div>
                </div>
              </div>
            </div>
            <div class="hint">{{ t('gateway.networkHint') }}</div>
          </el-collapse-item>
        </el-collapse>

        <div class="switches">
          <el-checkbox v-model="siteForm.preserveHost">{{ t('gateway.preserveHost') }}</el-checkbox>
        </div>
        <el-form-item :label="t('gateway.note')"><el-input v-model="siteForm.note" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="siteDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="submitSite">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>

    <!-- ============ 快速接入 ============ -->
    <el-dialog
      v-model="quickOpen"
      class="site-dialog"
      :title="t('gateway.quickTitle')"
      :width="isMobile ? '96%' : '540px'"
      append-to-body
    >
      <p class="hint">{{ t('gateway.quickHint') }}</p>
      <el-form label-position="top" class="dlg-form">
        <el-form-item :label="t('gateway.quickDomain')"><el-input v-model="quick.domain" placeholder="hello.example.com" /></el-form-item>
        <el-form-item :label="t('gateway.sourcePath')">
          <el-input v-model="quick.sourcePath" class="mono" placeholder="/fzsz" />
          <div class="hint">{{ t('gateway.sourcePathHint') }}</div>
        </el-form-item>
        <div class="grid-3">
          <el-form-item :label="t('gateway.targetScheme')">
            <el-select v-model="quick.targetScheme"><el-option label="https" value="https" /><el-option label="http" value="http" /></el-select>
          </el-form-item>
          <el-form-item :label="t('gateway.targetHost')"><el-input v-model="quick.targetHost" /></el-form-item>
          <el-form-item :label="t('gateway.targetPort')"><el-input-number v-model="quick.targetPort" :min="1" :max="65535" controls-position="right" style="width: 100%" /></el-form-item>
        </div>
        <el-form-item :label="t('gateway.targetPathLabel')">
          <el-input v-model="quick.targetPath" class="mono" placeholder="/boeyuLogs" />
        </el-form-item>
        <div class="grid-2">
          <el-form-item :label="t('gateway.httpPort')">
            <el-input-number v-model="quick.listenPort" :min="1" :max="65535" controls-position="right" style="width: 100%" />
          </el-form-item>
          <el-form-item :label="t('gateway.httpsPort')">
            <el-input-number v-model="quick.tlsPort" :min="1" :max="65535" controls-position="right" style="width: 100%" />
          </el-form-item>
        </div>
        <el-form-item :label="t('gateway.protocols')">
          <el-select v-model="quick.protocols" style="width: 100%">
            <el-option :label="t('gateway.protocolsBoth')" value="both" />
            <el-option :label="t('gateway.protocolsHttps')" value="https" />
            <el-option :label="t('gateway.protocolsHttp')" value="http" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('gateway.dnsAccount')">
          <el-select v-model="quick.dnsAccountId" clearable style="width: 100%" :placeholder="accounts.length ? '' : t('gateway.cfMissing')">
            <el-option v-for="a in accounts" :key="a.id" :label="a.name" :value="a.id" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="quickOpen = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="busy === 'quick'" @click="runQuick">{{ t('gateway.quickRun') }}</el-button>
      </template>
    </el-dialog>

    <!-- ============ 证书弹窗 ============ -->
    <el-dialog v-model="certDialog" class="site-dialog" :title="t('gateway.newCert')" :width="isMobile ? '96%' : '560px'" append-to-body>
      <el-form label-position="top">
        <el-form-item :label="t('gateway.certDomain')"><el-input v-model="certForm.domain" placeholder="hello.example.com" /></el-form-item>
        <el-form-item :label="t('gateway.certAltNames')"><el-input v-model="certForm.altNames" placeholder="www.hello.example.com" /></el-form-item>
        <div v-if="certMode === 'acme'" class="grid-2">
          <el-form-item :label="t('gateway.keyType')">
            <el-select v-model="certForm.keyType" style="width: 100%">
              <el-option :label="t('gateway.keyEc256')" value="ec-256" />
              <el-option :label="t('gateway.keyEc384')" value="ec-384" />
              <el-option :label="t('gateway.keyRsa2048')" value="rsa-2048" />
            </el-select>
            <div class="hint">{{ t('gateway.keyTypeHint') }}</div>
          </el-form-item>
          <el-form-item :label="t('gateway.challenge')">
            <el-select v-model="certForm.challenge" style="width: 100%" :disabled="certIsWildcard">
              <el-option :label="t('gateway.challengeDns')" value="dns-01" />
              <el-option :label="t('gateway.challengeHttp')" value="http-01" :disabled="certIsWildcard" />
            </el-select>
            <div v-if="certIsWildcard" class="hint warn">{{ t('gateway.wildcardForceDns') }}</div>
          </el-form-item>
        </div>
        <el-form-item v-if="certMode === 'acme'" :label="t('gateway.dnsAccount')">
          <el-select v-model="certForm.dnsAccountId" style="width: 100%">
            <el-option v-for="a in accounts" :key="a.id" :label="a.name" :value="a.id" />
          </el-select>
        </el-form-item>
        <template v-if="certMode === 'upload'">
          <el-form-item :label="t('gateway.certPem')"><el-input v-model="certForm.certPem" type="textarea" :rows="5" class="mono" /></el-form-item>
          <el-form-item :label="t('gateway.certKeyPem')"><el-input v-model="certForm.keyPem" type="textarea" :rows="5" class="mono" /></el-form-item>
        </template>
      </el-form>
      <template #footer>
        <el-button @click="certDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="submitCert">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>

    <!-- ============ 证书详情弹窗 ============ -->
    <el-dialog v-model="certDetailOpen" class="site-dialog" :title="certDetail?.domain || t('gateway.certDetail')" :width="isMobile ? '96%' : '620px'" append-to-body>
      <div v-loading="certDetailLoading" class="cert-detail">
        <template v-if="certDetail">
          <div v-if="certDetail.status === 'error' && certDetail.lastError" class="cert-err">{{ certDetail.lastError }}</div>
          <div class="cert-grid">
            <div class="cert-kv"><span class="k">{{ t('gateway.certSubject') }}</span><span class="v mono">{{ certDetail.subject || '—' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certIssuer') }}</span><span class="v">{{ certDetail.issuer || '—' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certSerial') }}</span><span class="v mono">{{ certDetail.serialNumber || '—' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certSignature') }}</span><span class="v">{{ certDetail.signatureAlgorithm || '—' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certValidFrom') }}</span><span class="v mono">{{ certDetail.validFrom ? new Date(certDetail.validFrom).toLocaleString() : '—' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certValidTo') }}</span><span class="v mono">{{ certDetail.validTo ? new Date(certDetail.validTo).toLocaleString() : (certDetail.expiresAt ? new Date(certDetail.expiresAt).toLocaleString() : '—') }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certSan') }}</span><span class="v mono">{{ certDetail.subjectAltNames || certDetail.altNames || '—' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certKey') }}</span><span class="v">{{ certDetail.publicKey || certDetail.keyType }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certChallenge') }}</span><span class="v">{{ certDetail.challenge === 'dns-01' ? 'DNS-01' : 'HTTP-01' }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certChain') }}</span><span class="v">{{ certDetail.chainCount }} {{ t('gateway.certChainUnit') }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certAutoRenew') }}</span><span class="v">{{ certDetail.autoRenew ? t('common.yes') : t('common.no') }}</span></div>
            <div class="cert-kv"><span class="k">{{ t('gateway.certHasPrivateKey') }}</span><span class="v">{{ certDetail.hasKey ? t('common.yes') : t('common.no') }}</span></div>
          </div>
        </template>
      </div>
    </el-dialog>

    <!-- ============ DNS 账号弹窗 ============ -->
    <el-dialog v-model="dnsOpen" class="site-dialog" :title="t('gateway.dnsAccount')" :width="isMobile ? '96%' : '520px'" append-to-body>
      <el-form label-position="top">
        <el-form-item :label="t('gateway.name')"><el-input v-model="dnsForm.name" /></el-form-item>
        <el-form-item :label="t('gateway.dnsToken')">
          <el-input v-model="dnsForm.apiToken" type="password" show-password :placeholder="t('gateway.dnsTokenHint')" />
        </el-form-item>
        <el-form-item :label="t('gateway.dnsDomain')">
          <el-input v-model="dnsForm.domain" :placeholder="t('gateway.dnsDomainHint')" />
          <div class="hint">{{ t('gateway.dnsDomainHint2') }}</div>
        </el-form-item>
        <el-form-item :label="t('gateway.dnsZone')">
          <el-input v-model="dnsForm.zoneId" :placeholder="t('gateway.dnsZoneHint')" />
        </el-form-item>
        <el-form-item :label="t('gateway.dnsPublicIp')">
          <div class="row-inline">
            <el-input v-model="dnsForm.publicIp" :placeholder="t('gateway.dnsPublicIpHint')" />
            <el-button @click="detectIp">{{ t('gateway.dnsDetect') }}</el-button>
          </div>
        </el-form-item>
        <el-checkbox v-model="dnsForm.autoDns">{{ t('gateway.dnsAuto') }}</el-checkbox>
      </el-form>
      <template #footer>
        <el-button :loading="busy === 'dns-test'" @click="testDns">{{ t('gateway.dnsTest') }}</el-button>
        <el-button @click="dnsOpen = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="saveDns">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>

    <!-- ============ DNS 记录弹窗（v0.9.5 恢复） ============ -->
    <el-dialog
      v-model="recDialog"
      class="site-dialog"
      :title="recEditingId ? t('dns.editRecord') : t('dns.newRecord')"
      :width="isMobile ? '96%' : '520px'"
      append-to-body
      :close-on-click-modal="false"
    >
      <el-form label-position="top">
        <div class="grid-2">
          <el-form-item :label="t('dns.type')">
            <el-select v-model="recForm.type" style="width: 100%">
              <el-option v-for="ty in REC_TYPES" :key="ty" :label="ty" :value="ty" />
            </el-select>
          </el-form-item>
          <el-form-item :label="t('dns.ttl')">
            <el-select v-model="recForm.ttl" style="width: 100%">
              <el-option v-for="o in TTL_OPTIONS" :key="o.value" :label="t(o.labelKey)" :value="o.value" />
            </el-select>
            <div class="hint">{{ t('dns.ttlHint') }}</div>
          </el-form-item>
        </div>
        <el-form-item :label="t('dns.name')">
          <el-input v-model="recForm.name" class="mono" :placeholder="t('dns.namePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('dns.content')">
          <el-input
            v-if="recForm.type === 'TXT'"
            v-model="recForm.content"
            type="textarea"
            :rows="3"
            class="mono"
            :placeholder="t('dns.contentPlaceholder')"
          />
          <el-input v-else v-model="recForm.content" class="mono" :placeholder="t('dns.contentPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('dns.proxied')">
          <el-switch v-model="recForm.proxied" :disabled="!canProxy(recForm.type)" />
          <div class="hint">{{ canProxy(recForm.type) ? t('dns.proxiedHint') : t('dns.proxiedUnsupported') }}</div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="recDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="recordsLoading" @click="submitRec">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>

    <!-- ============ 模块弹窗 ============ -->
    <el-dialog v-model="modDialog" class="site-dialog" :title="t('gateway.tabModules')" :width="isMobile ? '96%' : '560px'" append-to-body>
      <el-form label-position="top">
        <div class="grid-2">
          <el-form-item :label="t('gateway.moduleName')"><el-input v-model="modForm.name" /></el-form-item>
          <el-form-item :label="t('gateway.moduleKind')">
            <el-select v-model="modForm.kind" style="width: 100%">
              <el-option :label="t('gateway.kindBoeyu')" value="boeyu" />
              <el-option :label="t('gateway.kindHeader')" value="header" />
              <el-option :label="t('gateway.kindJwt')" value="jwt" />
              <el-option :label="t('gateway.kindNone')" value="none" />
            </el-select>
          </el-form-item>
        </div>
        <el-form-item :label="t('gateway.moduleConfig')">
          <el-input v-model="modForm.config" type="textarea" :rows="4" class="mono" :placeholder="t('gateway.configHint')" />
        </el-form-item>
        <el-form-item :label="t('gateway.moduleScope')">
          <el-select v-model="modForm.siteIds" multiple clearable style="width: 100%">
            <el-option v-for="s in sites" :key="s.id" :label="`${s.name} (:${s.listenPort})`" :value="s.id" />
          </el-select>
          <div class="hint">{{ t('gateway.moduleScopeHint') }}</div>
        </el-form-item>
        <el-checkbox v-model="modForm.enabled">{{ t('gateway.enabled') }}</el-checkbox>
      </el-form>
      <template #footer>
        <el-button @click="modDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="submitMod">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.ports {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}
.port {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 10px 14px;
  min-width: 150px;
  box-shadow: var(--shadow-soft);
}
.port.off {
  opacity: 0.55;
  border-style: dashed;
}
.port-num {
  font-size: 18px;
  font-weight: 700;
  letter-spacing: -0.02em;
}
.port-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 4px;
  font-size: 11.5px;
}
.port-err {
  color: var(--bad);
  font-size: 11px;
  margin-top: 4px;
}
.port-add {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  margin-bottom: 12px;
}
/* DNS 账号 pane（原独立页下沉） */
.dns-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
/* DNS 记录浏览（v0.9.5 恢复） */
.rec-section-title {
  margin: 18px 0 10px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.rec-selector {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.rec-sel {
  min-width: 200px;
  max-width: 300px;
}
.rec-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.rec-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 12px 14px;
  box-shadow: var(--shadow-soft);
}
.rec-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.rec-name {
  font-size: 12.5px;
  word-break: break-all;
}
.rec-content {
  margin-top: 6px;
  font-size: 12px;
  word-break: break-all;
  color: var(--ink-2);
}
.rec-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line-soft);
}
.rec-actions {
  display: flex;
  gap: 8px;
}
.type-tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 700;
  border: 1px solid var(--line);
  background: var(--field);
  color: var(--ink-2);
}
.type-tag.type--blue {
  background: rgba(47, 92, 246, 0.08);
  border-color: rgba(47, 92, 246, 0.2);
  color: var(--accent);
}
.type-tag.type--purple {
  background: rgba(136, 87, 229, 0.1);
  border-color: rgba(136, 87, 229, 0.24);
  color: #8857e5;
}
.type-tag.type--gray {
  color: var(--muted);
}
.type-tag.type--green {
  background: rgba(15, 157, 107, 0.1);
  border-color: rgba(15, 157, 107, 0.25);
  color: var(--ok);
}
.workers-tag {
  cursor: help;
}
.content-cell {
  word-break: break-all;
}
.dns-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 12px 14px;
  box-shadow: var(--shadow-soft);
}
.dns-head {
  display: flex;
  align-items: center;
  gap: 10px;
}
.dns-name {
  font-size: 13px;
  font-weight: 600;
}
.dns-meta {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.dns-meta .ok {
  color: var(--ok);
}
.dns-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--line-soft);
}
.tag {
  display: inline-block;
  padding: 1px 7px;
  white-space: nowrap;
  border-radius: 6px;
  background: var(--field);
  border: 1px solid var(--line);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--ink-2);
}
.tag-ok {
  background: rgba(15, 157, 107, 0.1);
  border-color: rgba(15, 157, 107, 0.25);
  color: var(--ok);
}
.tag-bad {
  background: rgba(224, 72, 63, 0.1);
  border-color: rgba(224, 72, 63, 0.25);
  color: var(--bad);
}
.tag-info {
  background: rgba(47, 92, 246, 0.08);
  border-color: rgba(47, 92, 246, 0.2);
  color: var(--accent);
}
.scope-tag {
  margin-right: 4px;
}
.bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.table-card {
  padding: 8px 14px 10px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  overflow: hidden;
  box-shadow: var(--shadow-soft);
}
.cell-name {
  font-weight: 600;
  font-size: 13px;
}
.mono {
  font-family: var(--mono);
}
.small {
  font-size: 11.5px;
}
.muted {
  color: var(--muted);
}
.bad {
  color: var(--bad);
}
.warn {
  color: var(--warn);
}
.empty {
  padding: 24px;
  text-align: center;
}
.dns-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.dns-chip {
  background: var(--field);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 3px 9px;
  font-size: 11.5px;
  cursor: pointer;
}
.dns-chip .del {
  font-style: normal;
  color: var(--bad);
  margin-left: 6px;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.grid-3 {
  display: grid;
  grid-template-columns: 1fr 1.4fr 1fr;
  gap: 12px;
}
.row-inline {
  display: flex;
  gap: 8px;
  width: 100%;
}
.switches {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  margin: 4px 0 12px;
}
.hint {
  font-size: 11.5px;
  color: var(--muted);
  margin-top: 4px;
  line-height: 1.45;
}
.form :deep(.el-form-item) {
  margin-bottom: 10px;
}

/* 分段小标题：把弹窗分成 入站 / 上游 两块，避免十几项平铺 */
.sec-label {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
  margin: 4px 0 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line-soft);
}
.map-preview {
  background: var(--field);
  border: 1px dashed var(--line);
  border-radius: 10px;
  padding: 9px 11px;
  font-size: 11.5px;
  color: var(--ink-2);
  word-break: break-all;
  margin: 0 0 14px;
}
/* v0.10.0 G9：端口绑定列表 */
.port-bindings {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 14px;
}
.port-binding-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 5px 0;
}
.port-kind { width: 92px; flex: none; }
.port-num { width: 130px; flex: none; }
.port-cert { flex: 1; min-width: 140px; }
.port-no-cert { flex: 1; font-size: 11px; color: var(--muted); }
.port-add-row {
  display: flex;
  gap: 8px;
  margin-top: 8px;
  flex-wrap: wrap;
}
.proto-group {
  display: flex;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
/* 证书模式按钮组：5 个选项文案长，移动端允许换行堆叠 */
.cert-mode-group {
  margin-bottom: 14px;
}
.cert-mode-group :deep(.el-radio-button) {
  margin: 0 6px 6px 0;
}
.cert-mode-body {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--field);
  border: 1px solid var(--line-soft);
  margin-bottom: 14px;
}
.cert-mode-body .hint {
  margin: 0;
}
.cert-auto {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--field);
  border: 1px solid var(--line-soft);
  margin-bottom: 14px;
}
.cert-auto-main {
  min-width: 0;
}
.cert-auto .hint {
  margin-top: 2px;
}
.cf-tip {
  font-size: 11px;
  color: var(--warn);
  white-space: nowrap;
}
.cf-tip a {
  color: var(--accent);
  text-decoration: underline;
}
.map-line {
  word-break: break-all;
  line-height: 1.45;
}

/* 网络选项折叠区 */
.net-collapse {
  border-top: 1px solid var(--line-soft);
  margin: 4px 0 10px;
}
.net-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.net-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 2px 0 4px;
}
.net-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.net-text {
  min-width: 0;
  flex: 1;
}
.net-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-2);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.net-item .hint {
  margin-top: 2px;
}
.mini-tag {
  padding: 0 5px;
  border-radius: 5px;
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: 10px;
  font-weight: 600;
}
.ttl-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 6px;
}

/* 移动端站点卡片 */
.site-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.site-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 12px 14px;
  box-shadow: var(--shadow-soft);
}
.site-card.off {
  opacity: 0.6;
}
.sc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.sc-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sc-map {
  margin-top: 8px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ink-2);
  word-break: break-all;
}
.sc-tags {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.sc-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--line-soft);
}

/* 弹窗：内容超高时自身滚动，绝不把页面撑出横向滚动条 */
:global(.site-dialog .el-dialog__body) {
  max-height: min(72vh, 760px);
  overflow-y: auto;
}

@media (max-width: 720px) {
  :global(.site-dialog) {
    margin-top: 3vh !important;
    margin-bottom: 3vh !important;
  }
  :global(.site-dialog .el-dialog__body) {
    max-height: 78vh;
    padding: 2px 14px 6px;
  }
  :global(.site-dialog .el-dialog__header) {
    padding: 14px 16px 4px;
  }
  :global(.site-dialog .el-dialog__footer) {
    padding: 8px 14px 14px;
  }
  :global(.site-dialog .el-radio-group) {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
}

@media (max-width: 720px) {
  .grid-2,
  .grid-3 {
    grid-template-columns: 1fr;
  }
  .ports {
    margin-bottom: 12px;
  }
  .port {
    min-width: calc(50% - 5px);
    flex: 1 1 calc(50% - 5px);
  }
}

.cert-detail {
  min-height: 120px;
}
.cert-err {
  margin-bottom: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--danger-soft, rgba(220, 38, 38, 0.08));
  color: var(--danger, #b91c1c);
  font-size: 12.5px;
  word-break: break-all;
}
.cert-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 0;
}
.cert-kv {
  display: flex;
  align-items: baseline;
  gap: 14px;
  padding: 9px 0;
  border-bottom: 1px solid var(--line-soft);
  min-width: 0;
}
.cert-kv:last-child {
  border-bottom: 0;
}
.cert-kv .k {
  flex: none;
  width: 92px;
  font-size: 12px;
  color: var(--muted);
}
.cert-kv .v {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12.5px;
  word-break: break-all;
}
</style>
