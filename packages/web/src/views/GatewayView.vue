<script setup lang="ts">
import { computed, h, onMounted, reactive, ref, watch } from 'vue';
import { NCollapse, NCollapseItem, NButton, NCheckbox, NDataTable, NInput, NInputNumber, NModal, NRadioButton, NRadioGroup, NSelect, NSwitch, NTabPane, NTabs, NTooltip } from 'naive-ui';
import type { DataTableColumns } from 'naive-ui';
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

/* ---------------- Naive UI 下拉选项 ---------------- */
const portProtocolOptions = computed(() => [
  { label: 'HTTP', value: 'http' },
  { label: 'SOCKS5', value: 'socks5' },
  { label: t('gateway.protocol.transparent'), value: 'transparent' },
]);
const portKindOptions = computed(() => [
  { label: t('gateway.portHttps'), value: 'tls' },
  { label: t('gateway.portHttp'), value: 'plain' },
]);
const schemeOptions = computed(() => [
  { label: 'HTTPS', value: 'https' },
  { label: 'HTTP', value: 'http' },
]);
const protocolsOptions = computed(() => [
  { label: t('gateway.protocolsBoth'), value: 'both' },
  { label: t('gateway.protocolsHttp'), value: 'http' },
  { label: t('gateway.protocolsHttps'), value: 'https' },
  { label: t('gateway.protocolsLegacy'), value: 'legacy' },
]);
const keyTypeOptions = computed(() => [
  { label: 'ECDSA P-256', value: 'ec-256' },
  { label: 'ECDSA P-384', value: 'ec-384' },
  { label: 'RSA 2048', value: 'rsa-2048' },
  { label: 'RSA 4096', value: 'rsa-4096' },
]);
const challengeOptions = computed(() => [
  { label: 'DNS-01', value: 'dns-01' },
  { label: 'HTTP-01', value: 'http-01' },
]);
const dnsAccountOptions = computed(() => accounts.value.map((a) => ({ label: a.name, value: a.id })));
const accountNameOptions = dnsAccountOptions;
const zoneOptions = computed(() => zones.value.map((z) => ({ label: `${z.name}${z.status ? ` · ${z.status}` : ''}`, value: z.id })));
const certLabelOptions = computed(() => certs.value.map((c) => ({ label: c.domain, value: c.id })));
const moduleOptions = computed(() => modules.value.map((m) => ({ label: m.name, value: m.id })));
const siteScopeOptions = computed(() => sites.value.map((s) => ({ label: s.name, value: s.id })));
const recTypeOptions = computed(() => REC_TYPES.map((v) => ({ label: v, value: v })));
const ttlOptions = computed(() => TTL_OPTIONS.map((o) => ({ label: t(o.labelKey), value: o.value })));
/** 身份模块类型（后端 kind 为自由字符串，这里给出内置三项） */
const MODULE_KINDS = ['boeyu', 'header', 'jwt'] as const;
function moduleKindLabel(kind: string): string {
  const cap = kind.charAt(0).toUpperCase() + kind.slice(1);
  const key = `gateway.kind${cap}`;
  const label = t(key);
  return label === key ? kind : label;
}
const modKindOptions = computed(() => MODULE_KINDS.map((k) => ({ label: moduleKindLabel(k), value: k })));

/* ---------------- 表格列定义 ---------------- */
const siteColumns = computed<DataTableColumns<Site>>(() => [
  {
    title: t('gateway.name'),
    key: 'name',
    minWidth: 150,
    render: (row) =>
      h('div', [
        h('div', { class: 'cell-name' }, row.name),
        h('div', { class: 'mono small muted' }, row.serverNames || t('gateway.allDomains')),
      ]),
  },
  {
    title: t('gateway.mapping'),
    key: 'mapping',
    minWidth: 260,
    render: (row) => h('div', { class: 'mono small map-line' }, mappingOf(row)),
  },
  {
    title: t('gateway.protocols'),
    key: 'protocols',
    width: 130,
    render: (row) => h('span', { class: 'tag tag-info' }, protocolLabel(row)),
  },
  {
    title: t('gateway.identityModule'),
    key: 'identityModuleId',
    minWidth: 110,
    render: (row) => moduleName(row.identityModuleId),
  },
  {
    title: t('gateway.enabled'),
    key: 'enabled',
    width: 74,
    render: (row) =>
      h(NSwitch, {
        value: row.enabled,
        size: 'small',
        'onUpdate:value': () => toggleSite(row),
      }),
  },
  {
    title: t('common.actions'),
    key: 'actions',
    width: 130,
    fixed: 'right',
    render: (row) =>
      h('div', { class: 'row-actions' }, [
        h(NButton, { text: true, type: 'primary', onClick: () => openEditSite(row) }, () => t('common.edit')),
        h(NButton, { text: true, type: 'error', onClick: () => removeSite(row) }, () => t('common.delete')),
      ]),
  },
]);

const certColumns = computed<DataTableColumns<CertificateRow>>(() => [
  {
    title: t('gateway.certDomain'),
    key: 'domain',
    minWidth: 200,
    render: (row) =>
      h('div', [
        h('div', { class: 'cell-name mono' }, row.domain),
        row.altNames ? h('div', { class: 'small muted' }, row.altNames) : null,
        row.hasKey === false ? h('div', { class: 'small bad' }, t('gateway.certNoKey')) : null,
      ]),
  },
  {
    title: t('gateway.certProvider'),
    key: 'provider',
    width: 130,
    render: (row) => certProviderLabel.value(row.provider),
  },
  {
    title: t('gateway.certStatus'),
    key: 'status',
    width: 120,
    render: (row) =>
      h(
        'span',
        { class: `tag ${row.status === 'active' ? 'tag-ok' : row.status === 'error' ? 'tag-bad' : 'tag-info'}` },
        row.status,
      ),
  },
  {
    title: t('gateway.certExpires'),
    key: 'daysLeft',
    minWidth: 150,
    render: (row) => {
      if (row.daysLeft === null) return h('span', { class: 'muted' }, '—');
      if (row.daysLeft < 0) return h('span', { class: 'bad' }, t('gateway.certDaysExpired'));
      return h(
        'span',
        { class: row.daysLeft < 20 ? 'warn' : '' },
        t('gateway.certDaysLeft').replace('{n}', String(row.daysLeft)),
      );
    },
  },
  {
    title: t('common.actions'),
    key: 'actions',
    width: 210,
    fixed: 'right',
    render: (row) =>
      h('div', { class: 'row-actions' }, [
        h(NButton, { text: true, type: 'primary', onClick: () => openCertDetail(row) }, () => t('gateway.certDetail')),
        row.provider === 'letsencrypt'
          ? h(
              NButton,
              { text: true, type: 'primary', loading: busy.value === row.id, onClick: () => issueCert(row) },
              () => t('gateway.certIssue'),
            )
          : null,
        h(NButton, { text: true, type: 'error', onClick: () => removeCert(row) }, () => t('common.delete')),
      ]),
  },
]);

const moduleColumns = computed<DataTableColumns<IdentityModule>>(() => [
  { title: t('gateway.moduleName'), key: 'name', minWidth: 160 },
  {
    title: t('gateway.moduleKind'),
    key: 'kind',
    width: 130,
    render: (row) => moduleKindLabel(row.kind),
  },
  {
    title: t('gateway.moduleScope'),
    key: 'siteIds',
    minWidth: 220,
    render: (row) =>
      row.siteIds.length === 0
        ? h('span', { class: 'muted' }, '—')
        : h(
            'div',
            { class: 'scope-tags' },
            row.siteIds.map((sid) => h('span', { key: sid, class: 'tag tag-info scope-tag' }, siteName(sid))),
          ),
  },
  {
    title: t('gateway.enabled'),
    key: 'enabled',
    width: 80,
    render: (row) =>
      h('span', { class: row.enabled ? 'tag tag-ok' : 'tag' }, row.enabled ? t('common.yes') : t('common.no')),
  },
  {
    title: t('common.actions'),
    key: 'actions',
    width: 150,
    fixed: 'right',
    render: (row) =>
      h('div', { class: 'row-actions' }, [
        h(NButton, { text: true, type: 'primary', onClick: () => openMod(row) }, () => t('common.edit')),
        h(NButton, { text: true, type: 'error', onClick: () => removeMod(row) }, () => t('common.delete')),
      ]),
  },
]);

const recordColumns = computed<DataTableColumns<DnsRecord>>(() => [
  {
    title: t('dns.type'),
    key: 'type',
    width: 96,
    render: (row) => h('span', { class: `type-tag ${recTypeClass(row.type)}` }, row.type),
  },
  {
    title: t('dns.name'),
    key: 'name',
    minWidth: 180,
    render: (row) => h('span', { class: 'mono' }, row.name),
  },
  {
    title: t('dns.pointTo'),
    key: 'content',
    minWidth: 220,
    render: (row) =>
      isCfWorkersRecord(row)
        ? h(NTooltip, { placement: 'top' }, {
            trigger: () => h('span', { class: 'tag tag-info workers-tag' }, t('dns.workersDomain')),
            default: () => row.content,
          })
        : h('span', { class: 'mono content-cell' }, row.content),
  },
  {
    title: t('dns.ttl'),
    key: 'ttl',
    width: 90,
    render: (row) => h('span', { class: 'muted' }, recTtlLabel(row.ttl)),
  },
  {
    title: t('dns.proxied'),
    key: 'proxied',
    width: 90,
    render: (row) =>
      h('span', { class: row.proxied ? 'tag tag-ok' : 'tag' }, row.proxied ? t('dns.proxiedOn') : t('dns.proxiedOff')),
  },
  {
    title: t('common.actions'),
    key: 'actions',
    width: 130,
    fixed: 'right',
    render: (row) =>
      h('div', { class: 'row-actions' }, [
        h(NButton, { text: true, type: 'primary', onClick: () => openRecEdit(row) }, () => t('common.edit')),
        h(
          NButton,
          { text: true, type: 'error', loading: recBusyId.value === row.id, onClick: () => removeRec(row) },
          () => t('common.delete'),
        ),
      ]),
  },
]);
</script>

<template>
  <div>
    <PageHeader :title="t('gateway.title')" :subtitle="t('gateway.subtitle')">
      <NButton :loading="loading" @click="loadAll"><span class="btn-ico"><LucideIcon name="refresh-cw" :size="14" /></span>{{ t('common.refresh') }}</NButton>
    </PageHeader>

    <NTabs v-model:value="tab" type="line" class="tabs" display-directive="show:lazy">
      <!-- ============ 站点 ============ -->
      <NTabPane :label="t('gateway.tabSites')" name="sites">
        <div class="bar">
          <NButton type="primary" @click="openCreateSite"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.newSite') }}</NButton>
          <NButton @click="quickOpen = true">{{ t('gateway.quickTitle') }}</NButton>
        </div>

        <!-- 移动端：卡片列表，避免宽表格被迫左右滑动 -->
        <div v-if="isMobile" class="site-cards">
          <div v-for="row in sites" :key="row.id" class="site-card" :class="{ off: !row.enabled }">
            <div class="sc-head">
              <div class="sc-title">
                <span class="cell-name">{{ row.name }}</span>
                <span class="mono small muted">{{ row.serverNames || t('gateway.allDomains') }}</span>
              </div>
              <NSwitch :value="row.enabled" size="small" @update:value="() => toggleSite(row)" />
            </div>
            <div class="sc-map mono">{{ mappingOf(row) }}</div>
            <div class="sc-tags">
              <span class="tag tag-info">{{ protocolLabel(row) }}</span>
              <span class="tag" :class="row.tls ? 'tag-ok' : ''">{{ row.tls ? 'TLS' : 'PLAIN' }}</span>
              <span v-if="row.identityModuleId" class="tag">{{ moduleName(row.identityModuleId) }}</span>
            </div>
            <div class="sc-actions">
              <NButton size="small" @click="openEditSite(row)">{{ t('common.edit') }}</NButton>
              <NButton size="small" type="error" ghost @click="removeSite(row)">{{ t('common.delete') }}</NButton>
            </div>
          </div>
          <div v-if="sites.length === 0" class="empty muted">{{ t('gateway.noSite') }}</div>
        </div>

        <div v-else class="table-card">
          <NDataTable
            :columns="siteColumns"
            :data="sites"
            :row-key="(row: Site) => row.id"
            :loading="loading"
            :bordered="false"
            size="small"
            :scroll-x="860"
          />
        </div>
      </NTabPane>

      <!-- ============ 证书 ============ -->
      <NTabPane :label="t('gateway.tabCerts')" name="certs">
        <div class="bar">
          <NButton type="primary" @click="openCertDialog('acme')"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.newCert') }}</NButton>
          <NButton @click="openCertDialog('self')">{{ t('gateway.certSelfSigned') }}</NButton>
          <NButton @click="openCertDialog('upload')">{{ t('gateway.certUpload') }}</NButton>
          <NButton @click="openDns()">{{ t('gateway.dnsAccount') }}</NButton>
        </div>

        <div class="dns-line" v-if="accounts.length">
          <span class="muted small">{{ t('gateway.dnsAccount') }}:</span>
          <span v-for="a in accounts" :key="a.id" class="dns-chip" @click="openDns(a)">
            {{ a.name }} · {{ a.apiTokenMasked }}
            <i class="del" @click.stop="removeDns(a)">×</i>
          </span>
        </div>

        <div class="table-card">
          <NDataTable
            :columns="certColumns"
            :data="certs"
            :row-key="(row: CertificateRow) => row.id"
            :loading="loading"
            :bordered="false"
            size="small"
            :scroll-x="810"
          />
        </div>
        <div v-if="certs.length === 0" class="empty muted">{{ t('common.empty') }}</div>
      </NTabPane>

      <!-- ============ 身份模块 ============ -->
      <NTabPane :label="t('gateway.tabModules')" name="modules">
        <div class="bar">
          <NButton type="primary" @click="openMod()"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('common.edit') }}</NButton>
        </div>
        <div class="table-card">
          <NDataTable
            :columns="moduleColumns"
            :data="modules"
            :row-key="(row: IdentityModule) => row.id"
            :loading="loading"
            :bordered="false"
            size="small"
            :scroll-x="780"
          />
        </div>
      </NTabPane>

      <!-- ============ 端口（原 /gateway/ports 独立页下沉，F10.1） ============ -->
      <NTabPane :label="t('nav.gatewayPorts')" name="ports">
        <div class="ports">
          <div v-for="p in ports" :key="p.port" class="port" :class="{ off: !p.listening }">
            <div class="port-num mono">{{ p.port }}</div>
            <div class="port-meta">
              <span class="tag" :class="p.tls ? 'tag-ok' : ''">{{ p.tls ? 'HTTPS' : 'HTTP' }}</span>
              <!-- v2.0.0-a14：入站协议标签（http / socks5 / transparent） -->
              <span v-if="p.protocol && p.protocol !== 'http'" class="tag tag-bad">{{ t('gateway.protocol.' + p.protocol) }}</span>
              <span v-if="p.console" class="tag tag-info">{{ t('gateway.portConsole') }}</span>
              <span class="muted">{{ p.sites }} {{ t('gateway.portSites') }}</span>
              <NButton v-if="p.declared" size="small" type="error" text @click="removePort(p.port)">{{ t('common.delete') }}</NButton>
            </div>
            <div v-if="p.note" class="muted small">{{ p.note }}</div>
            <div v-if="p.error" class="port-err">{{ p.error }}</div>
          </div>
          <div v-if="ports.length === 0" class="muted small">{{ t('common.loading') }}</div>
        </div>
        <!-- v2.0.0-a14：手工端口（支持入站协议 http / socks5 / transparent） -->
        <div class="port-add">
          <NInputNumber v-model:value="portDraft.port" :placeholder="t('gateway.portPlaceholder')" :show-button="false" size="small" style="width: 110px" />
          <NSelect v-model:value="portDraft.protocol" size="small" style="width: 130px" :options="portProtocolOptions" />
          <NInput v-model:value="portDraft.note" :placeholder="t('gateway.portNotePlaceholder')" size="small" style="max-width: 200px" />
          <NButton size="small" type="primary" @click="savePort">{{ t('gateway.portAdd') }}</NButton>
        </div>
        <p class="hint">{{ t('gateway.portsHint') }} {{ t('gateway.portsProtocolHint') }}</p>
      </NTabPane>

      <!-- ============ DNS 账号（原 /gateway/dns 独立页下沉，F10.1） ============ -->
      <NTabPane :label="t('nav.gatewayDns')" name="dns">
        <div class="bar">
          <NButton type="primary" @click="openDns()"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>{{ t('gateway.dnsAccount') }}</NButton>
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
              <NButton size="small" @click="openDns(a)">{{ t('common.edit') }}</NButton>
              <NButton size="small" type="error" ghost @click="removeDns(a)">{{ t('common.delete') }}</NButton>
            </div>
          </div>
        </div>
        <p class="hint">{{ t('gateway.dnsHint') }}</p>

        <!-- v0.9.5 记录列表恢复（原 DnsView 下沉）：账号 / Zone 联动 + 记录表 -->
        <template v-if="accounts.length > 0">
          <div class="rec-section-title">{{ t('dns.title') }}</div>
          <div class="rec-selector">
            <NSelect v-model:value="recAccountId" class="rec-sel" :placeholder="t('dns.account')" :options="dnsAccountOptions" />
            <NSelect
              v-model:value="recZoneId"
              class="rec-sel"
              :options="zoneOptions"
              :placeholder="zonesLoading ? t('dns.loadingZones') : t('dns.zone')"
              :loading="zonesLoading"
            />
            <NButton type="primary" :disabled="!recZoneId" @click="openRecCreate"><span class="btn-ico"><LucideIcon name="plus" :size="14" /></span>
              {{ t('dns.newRecord') }}
            </NButton>
            <span class="pill">{{ t('dns.total', { n: records.length }) }}</span>
          </div>

          <!-- 移动端卡片 -->
          <div v-if="isMobile" class="rec-cards">
            <div v-for="row in records" :key="row.id" class="rec-card">
              <div class="rec-head">
                <span class="type-tag" :class="recTypeClass(row.type)">{{ row.type }}</span>
                <span class="mono rec-name">{{ row.name }}</span>
              </div>
              <div class="mono rec-content">
                <!-- CF Workers 自定义域名：AAAA + 100::/100::1 + proxied → 徽标，不展示占位值 -->
                <NTooltip v-if="isCfWorkersRecord(row)" placement="top">
                  <template #trigger>
                    <span class="tag tag-info workers-tag">{{ t('dns.workersDomain') }}</span>
                  </template>
                  {{ row.content }}
                </NTooltip>
                <template v-else>{{ row.content }}</template>
              </div>
              <div class="rec-foot">
                <span class="muted small">{{ t('dns.ttl') }} · {{ recTtlLabel(row.ttl) }}</span>
                <span class="rec-actions">
                  <NButton size="small" @click="openRecEdit(row)">{{ t('common.edit') }}</NButton>
                  <NButton size="small" type="error" ghost :loading="recBusyId === row.id" @click="removeRec(row)">
                    {{ t('common.delete') }}
                  </NButton>
                </span>
              </div>
            </div>
            <div v-if="records.length === 0 && !recordsLoading" class="empty muted">{{ t('dns.noRecords') }}</div>
          </div>

          <!-- 桌面表格 -->
          <div v-else class="table-card">
            <NDataTable
              :columns="recordColumns"
              :data="records"
              :row-key="(row: DnsRecord) => row.id"
              :loading="recordsLoading"
              :bordered="false"
              size="small"
              :scroll-x="880"
            />
            <div v-if="records.length === 0 && !recordsLoading" class="empty muted">{{ t('dns.noRecords') }}</div>
          </div>
        </template>
      </NTabPane>
    </NTabs>

    <!-- ============ 站点弹窗 ============ -->
    <NModal
      :show="siteDialog"
      preset="card"
      :title="editingSiteId ? t('gateway.editSite') : t('gateway.newSite')"
      :style="{ width: isMobile ? '96vw' : '660px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      :mask-closable="false"
      class="site-dialog"
      @update:show="siteDialog = $event"
    >
      <div class="form dlg-form">
        <div class="grid-2">
          <div class="field">
          <div class="label">{{ t('gateway.name') }}</div><NInput v-model:value="siteForm.name" /></div>
          <div class="field">
          <div class="label">{{ t('gateway.enabled') }}</div>
            <NSwitch v-model:value="siteForm.enabled" />
          </div>
        </div>

        <div class="field">
          <div class="label">{{ t('gateway.serverNames') }}</div>
          <NInput v-model:value="siteForm.serverNames" placeholder="hello.example.com, www.hello.example.com" />
          <div class="hint">{{ t('gateway.serverNamesHint') }}</div>
        </div>

        <!-- v0.10.0 G9：删除协议模式，直接给出 HTTP/HTTPS 端口列表 + 加号；HTTPS 每项可选证书 -->
        <div class="sec-label">{{ t('gateway.portBindings') }}</div>
        <div class="port-bindings">
          <div v-for="(b, i) in siteForm.portBindings" :key="i" class="port-binding-row">
            <NSelect
              :value="b.tls ? 'tls' : 'plain'"
              class="port-kind"
              size="small"
              :options="portKindOptions"
              @update:value="(v: string) => (b.tls = v === 'tls')"
            />
            <NInputNumber v-model:value="b.port" :min="1" :max="65535" :show-button="false" size="small" class="port-num" />
            <NSelect
              v-if="b.tls"
              v-model:value="b.certificateId"
              size="small"
              class="port-cert"
              clearable
              :options="certLabelOptions"
              :placeholder="t('gateway.portCertDefault')"
            />
            <span v-else class="port-no-cert">{{ t('gateway.portPlaintext') }}</span>
            <button class="btn btn--sm btn--danger" type="button" @click="removePortBinding(i)">×</button>
          </div>
          <div class="port-add-row">
            <button class="btn btn--sm" type="button" @click="addPortBinding(false)">+ {{ t('gateway.addHttpPort') }}</button>
            <button class="btn btn--sm" type="button" @click="addPortBinding(true)">+ {{ t('gateway.addHttpsPort') }}</button>
          </div>
          <div class="hint">{{ t('gateway.portBindingsHint') }}</div>
        </div>

        <div class="field">
          <div class="label">{{ t('gateway.sourcePath') }}</div>
          <NInput v-model:value="siteForm.sourcePath" class="mono" placeholder="/fzsz" />
          <div class="hint">{{ t('gateway.sourcePathHint') }}</div>
        </div>

        <div class="sec-label">{{ t('gateway.upstream') }}</div>
        <div class="grid-3">
          <div class="field">
          <div class="label">{{ t('gateway.targetScheme') }}</div>
            <NSelect v-model:value="siteForm.targetScheme" style="width: 100%" :options="schemeOptions" />
          </div>
          <div class="field">
          <div class="label">{{ t('gateway.targetHost') }}</div><NInput v-model:value="siteForm.targetHost" /></div>
          <div class="field">
          <div class="label">{{ t('gateway.targetPort') }}</div>
            <NInputNumber v-model:value="siteForm.targetPort" :min="1" :max="65535" :show-button="false" style="width: 100%" />
          </div>
        </div>

        <div class="field">
          <div class="label">{{ t('gateway.targetPathLabel') }}</div>
          <NInput v-model:value="siteForm.targetPath" class="mono" placeholder="/boeyuLogs" />
          <div class="hint">{{ t('gateway.targetPathHint') }}</div>
        </div>

        <div class="map-preview mono">{{ mappingPreview }}</div>

        <div class="sec-label">{{ t('gateway.certSection') }}</div>
        <NRadioGroup v-model:value="siteCertMode" class="proto-group cert-mode-group">
          <NRadioButton value="existing">{{ t('gateway.certModeExisting') }}</NRadioButton>
          <NRadioButton value="le-dns">{{ t('gateway.certModeLeDns') }}</NRadioButton>
          <NRadioButton value="le-http">{{ t('gateway.certModeLeHttp') }}</NRadioButton>
          <NRadioButton value="self">{{ t('gateway.certModeSelf') }}</NRadioButton>
          <NRadioButton value="upload">{{ t('gateway.certModeUpload') }}</NRadioButton>
        </NRadioGroup>

        <div v-if="siteCertMode === 'existing'" class="grid-2">
          <div class="field">
          <div class="label">{{ t('gateway.certificate') }}</div>
            <NSelect
              v-model:value="siteForm.certificateId"
              clearable
              style="width: 100%"
              :options="certLabelOptions"
              :placeholder="t('gateway.certPick')"
            />
            <div v-if="certs.length === 0" class="hint">
              {{ t('gateway.certNone') }} ·
              <a href="#" @click.prevent="tab = 'certs'">{{ t('gateway.tabCerts') }}</a>
            </div>
          </div>
        </div>
        <div v-else-if="siteCertMode === 'le-dns'" class="field">
          <div class="label">{{ t('gateway.dnsAccount') }}</div>
          <NSelect
            v-model:value="siteCert.dnsAccountId"
            style="width: 100%"
            :options="accountNameOptions"
            :placeholder="accounts.length ? t('gateway.certPickDns') : t('gateway.cfMissing')"
          />
          <div v-if="accounts.length === 0" class="hint">
            {{ t('gateway.cfMissing') }} ·
            <a href="#" @click.prevent="tab = 'dns'">{{ t('gateway.goCf') }}</a>
          </div>
          <div class="hint">{{ t('gateway.certModeLeDnsHint') }}</div>
        </div>
        <div v-else-if="siteCertMode === 'le-http'" class="cert-mode-body">
          <div class="hint">{{ t('gateway.certModeLeHttpHint') }}</div>
          <div v-if="siteIsWildcard" class="hint warn">{{ t('gateway.wildcardForceDns') }}</div>
        </div>
        <div v-else-if="siteCertMode === 'self'" class="cert-mode-body">
          <div class="hint">{{ t('gateway.certModeSelfHint') }}</div>
        </div>
        <template v-else>
          <div class="field">
          <div class="label">{{ t('gateway.certPem') }}</div>
            <NInput v-model:value="siteCert.certPem" type="textarea" :rows="5" class="mono" />
          </div>
          <div class="field">
          <div class="label">{{ t('gateway.certKeyPem') }}</div>
            <NInput v-model:value="siteCert.keyPem" type="textarea" :rows="5" class="mono" />
          </div>
        </template>

        <div class="field">
          <div class="label">{{ t('gateway.identityModule') }}</div>
          <NSelect v-model:value="siteForm.identityModuleId" clearable style="width: 100%" :options="moduleOptions" />
        </div>

        <div class="field">
          <div class="label">{{ t('gateway.extraHeaders') }}</div>
          <NInput v-model:value="siteForm.extraHeaders" class="mono" placeholder='{"X-Foo":"bar"}' />
        </div>

        <!-- 网络选项：4 个开关 + 缓存 TTL，折叠以免弹窗过长 -->
        <NCollapse class="net-collapse" :default-expanded-names="[]">
          <NCollapseItem name="net">
            <template #title>
              <span class="net-title">{{ t('gateway.networkOptions') }}</span>
            </template>
            <div class="net-grid">
              <div class="net-item">
                <NSwitch v-model:value="siteForm.blockExploits" size="small" />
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
                <NSwitch v-model:value="siteForm.cacheEnabled" size="small" />
                <div class="net-text">
                  <div class="net-name">{{ t('gateway.cacheEnabled') }}</div>
                  <div class="hint">{{ t('gateway.cacheEnabledHint') }}</div>
                  <div v-if="siteForm.cacheEnabled" class="ttl-row">
                    <NInputNumber
                      v-model:value="siteForm.cacheTtl"
                      :min="1"
                      :max="86400"
                      size="small"
                      :show-button="false"
                      style="width: 120px"
                    />
                    <span class="muted small">{{ t('gateway.cacheTtl') }}</span>
                    <span class="muted small">{{ t('gateway.cacheTtlHint') }}</span>
                  </div>
                </div>
              </div>
            </div>
            <div class="hint">{{ t('gateway.networkHint') }}</div>
          </NCollapseItem>
        </NCollapse>

        <div class="switches">
          <NCheckbox v-model:checked="siteForm.preserveHost">{{ t('gateway.preserveHost') }}</NCheckbox>
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.note') }}</div><NInput v-model:value="siteForm.note" /></div>
      </div>
      <template #footer>
        <NButton @click="siteDialog = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="saving" @click="submitSite">{{ t('common.save') }}</NButton>
      </template>
    </NModal>

    <!-- ============ 快速接入 ============ -->
    <NModal
      :show="quickOpen"
      preset="card"
      :title="t('gateway.quickTitle')"
      :style="{ width: isMobile ? '96vw' : '540px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      class="site-dialog"
      @update:show="quickOpen = $event"
    >
      <p class="hint">{{ t('gateway.quickHint') }}</p>
      <div class="dlg-form">
        <div class="field">
          <div class="label">{{ t('gateway.quickDomain') }}</div><NInput v-model:value="quick.domain" placeholder="hello.example.com" /></div>
        <div class="field">
          <div class="label">{{ t('gateway.sourcePath') }}</div>
          <NInput v-model:value="quick.sourcePath" class="mono" placeholder="/fzsz" />
          <div class="hint">{{ t('gateway.sourcePathHint') }}</div>
        </div>
        <div class="grid-3">
          <div class="field">
          <div class="label">{{ t('gateway.targetScheme') }}</div>
            <NSelect v-model:value="quick.targetScheme" :options="schemeOptions" />
          </div>
          <div class="field">
          <div class="label">{{ t('gateway.targetHost') }}</div><NInput v-model:value="quick.targetHost" /></div>
          <div class="field">
          <div class="label">{{ t('gateway.targetPort') }}</div><NInputNumber v-model:value="quick.targetPort" :min="1" :max="65535" :show-button="false" style="width: 100%" /></div>
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.targetPathLabel') }}</div>
          <NInput v-model:value="quick.targetPath" class="mono" placeholder="/boeyuLogs" />
        </div>
        <div class="grid-2">
          <div class="field">
          <div class="label">{{ t('gateway.httpPort') }}</div>
            <NInputNumber v-model:value="quick.listenPort" :min="1" :max="65535" :show-button="false" style="width: 100%" />
          </div>
          <div class="field">
          <div class="label">{{ t('gateway.httpsPort') }}</div>
            <NInputNumber v-model:value="quick.tlsPort" :min="1" :max="65535" :show-button="false" style="width: 100%" />
          </div>
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.protocols') }}</div>
          <NSelect v-model:value="quick.protocols" style="width: 100%" :options="protocolsOptions" />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsAccount') }}</div>
          <NSelect
            v-model:value="quick.dnsAccountId"
            clearable
            style="width: 100%"
            :options="accountNameOptions"
            :placeholder="accounts.length ? '' : t('gateway.cfMissing')"
          />
        </div>
      </div>
      <template #footer>
        <NButton @click="quickOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="busy === 'quick'" @click="runQuick">{{ t('gateway.quickRun') }}</NButton>
      </template>
    </NModal>

    <!-- ============ 证书弹窗 ============ -->
    <NModal
      :show="certDialog"
      preset="card"
      :title="t('gateway.newCert')"
      :style="{ width: isMobile ? '96vw' : '560px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      class="site-dialog"
      @update:show="certDialog = $event"
    >
      <div class="dlg-form">
        <div class="field">
          <div class="label">{{ t('gateway.certDomain') }}</div><NInput v-model:value="certForm.domain" placeholder="hello.example.com" /></div>
        <div class="field">
          <div class="label">{{ t('gateway.certAltNames') }}</div><NInput v-model:value="certForm.altNames" placeholder="www.hello.example.com" /></div>
        <div v-if="certMode === 'acme'" class="grid-2">
          <div class="field">
          <div class="label">{{ t('gateway.keyType') }}</div>
            <NSelect v-model:value="certForm.keyType" style="width: 100%" :options="keyTypeOptions" />
            <div class="hint">{{ t('gateway.keyTypeHint') }}</div>
          </div>
          <div class="field">
          <div class="label">{{ t('gateway.challenge') }}</div>
            <NSelect v-model:value="certForm.challenge" style="width: 100%" :disabled="certIsWildcard" :options="challengeOptions" />
            <div v-if="certIsWildcard" class="hint warn">{{ t('gateway.wildcardForceDns') }}</div>
          </div>
        </div>
        <div v-if="certMode === 'acme'" class="field">
          <div class="label">{{ t('gateway.dnsAccount') }}</div>
          <NSelect v-model:value="certForm.dnsAccountId" style="width: 100%" :options="accountNameOptions" />
        </div>
        <template v-if="certMode === 'upload'">
          <div class="field">
          <div class="label">{{ t('gateway.certPem') }}</div><NInput v-model:value="certForm.certPem" type="textarea" :rows="5" class="mono" /></div>
          <div class="field">
          <div class="label">{{ t('gateway.certKeyPem') }}</div><NInput v-model:value="certForm.keyPem" type="textarea" :rows="5" class="mono" /></div>
        </template>
      </div>
      <template #footer>
        <NButton @click="certDialog = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="saving" @click="submitCert">{{ t('common.save') }}</NButton>
      </template>
    </NModal>

    <!-- ============ 证书详情弹窗 ============ -->
    <NModal
      :show="certDetailOpen"
      preset="card"
      :title="certDetail?.domain || t('gateway.certDetail')"
      :style="{ width: isMobile ? '96vw' : '620px' }"
      :bordered="false"
      :segmented="{ content: 'soft' }"
      class="site-dialog"
      @update:show="certDetailOpen = $event"
    >
      <div class="cert-detail">
        <div v-if="certDetailLoading" class="muted small">{{ t('common.loading') }}</div>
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
    </NModal>

    <!-- ============ DNS 账号弹窗 ============ -->
    <NModal
      :show="dnsOpen"
      preset="card"
      :title="t('gateway.dnsAccount')"
      :style="{ width: isMobile ? '96vw' : '520px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      class="site-dialog"
      @update:show="dnsOpen = $event"
    >
      <div class="dlg-form">
        <div class="field">
          <div class="label">{{ t('gateway.name') }}</div><NInput v-model:value="dnsForm.name" /></div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsToken') }}</div>
          <NInput v-model:value="dnsForm.apiToken" type="password" show-password-on="click" :placeholder="t('gateway.dnsTokenHint')" />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsDomain') }}</div>
          <NInput v-model:value="dnsForm.domain" :placeholder="t('gateway.dnsDomainHint')" />
          <div class="hint">{{ t('gateway.dnsDomainHint2') }}</div>
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsZone') }}</div>
          <NInput v-model:value="dnsForm.zoneId" :placeholder="t('gateway.dnsZoneHint')" />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.dnsPublicIp') }}</div>
          <div class="row-inline">
            <NInput v-model:value="dnsForm.publicIp" :placeholder="t('gateway.dnsPublicIpHint')" />
            <NButton @click="detectIp">{{ t('gateway.dnsDetect') }}</NButton>
          </div>
        </div>
        <NCheckbox v-model:checked="dnsForm.autoDns">{{ t('gateway.dnsAuto') }}</NCheckbox>
      </div>
      <template #footer>
        <NButton :loading="busy === 'dns-test'" @click="testDns">{{ t('gateway.dnsTest') }}</NButton>
        <NButton @click="dnsOpen = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="saving" @click="saveDns">{{ t('common.save') }}</NButton>
      </template>
    </NModal>

    <!-- ============ DNS 记录弹窗（v0.9.5 恢复） ============ -->
    <NModal
      :show="recDialog"
      preset="card"
      :title="recEditingId ? t('dns.editRecord') : t('dns.newRecord')"
      :style="{ width: isMobile ? '96vw' : '520px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      :mask-closable="false"
      class="site-dialog"
      @update:show="recDialog = $event"
    >
      <div class="dlg-form">
        <div class="grid-2">
          <div class="field">
          <div class="label">{{ t('dns.type') }}</div>
            <NSelect v-model:value="recForm.type" style="width: 100%" :options="recTypeOptions" />
          </div>
          <div class="field">
          <div class="label">{{ t('dns.ttl') }}</div>
            <NSelect v-model:value="recForm.ttl" style="width: 100%" :options="ttlOptions" />
            <div class="hint">{{ t('dns.ttlHint') }}</div>
          </div>
        </div>
        <div class="field">
          <div class="label">{{ t('dns.name') }}</div>
          <NInput v-model:value="recForm.name" class="mono" :placeholder="t('dns.namePlaceholder')" />
        </div>
        <div class="field">
          <div class="label">{{ t('dns.content') }}</div>
          <NInput
            v-if="recForm.type === 'TXT'"
            v-model:value="recForm.content"
            type="textarea"
            :rows="3"
            class="mono"
            :placeholder="t('dns.contentPlaceholder')"
          />
          <NInput v-else v-model:value="recForm.content" class="mono" :placeholder="t('dns.contentPlaceholder')" />
        </div>
        <div class="field">
          <div class="label">{{ t('dns.proxied') }}</div>
          <NSwitch v-model:value="recForm.proxied" :disabled="!canProxy(recForm.type)" />
          <div class="hint">{{ canProxy(recForm.type) ? t('dns.proxiedHint') : t('dns.proxiedUnsupported') }}</div>
        </div>
      </div>
      <template #footer>
        <NButton @click="recDialog = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="recordsLoading" @click="submitRec">{{ t('common.save') }}</NButton>
      </template>
    </NModal>

    <!-- ============ 模块弹窗 ============ -->
    <NModal
      :show="modDialog"
      preset="card"
      :title="t('gateway.tabModules')"
      :style="{ width: isMobile ? '96vw' : '560px' }"
      :bordered="false"
      :segmented="{ content: 'soft', footer: 'soft' }"
      class="site-dialog"
      @update:show="modDialog = $event"
    >
      <div class="dlg-form">
        <div class="grid-2">
          <div class="field">
          <div class="label">{{ t('gateway.moduleName') }}</div><NInput v-model:value="modForm.name" /></div>
          <div class="field">
          <div class="label">{{ t('gateway.moduleKind') }}</div>
            <NSelect v-model:value="modForm.kind" style="width: 100%" :options="modKindOptions" />
          </div>
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.moduleConfig') }}</div>
          <NInput v-model:value="modForm.config" type="textarea" :rows="4" class="mono" :placeholder="t('gateway.configHint')" />
        </div>
        <div class="field">
          <div class="label">{{ t('gateway.moduleScope') }}</div>
          <NSelect v-model:value="modForm.siteIds" multiple clearable style="width: 100%" :options="siteScopeOptions" />
          <div class="hint">{{ t('gateway.moduleScopeHint') }}</div>
        </div>
        <NCheckbox v-model:checked="modForm.enabled">{{ t('gateway.enabled') }}</NCheckbox>
      </div>
      <template #footer>
        <NButton @click="modDialog = false">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :loading="saving" @click="submitMod">{{ t('common.save') }}</NButton>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.ports {
  display: flex;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-bottom: 16px;
}
.port {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  padding: var(--sp-3) var(--sp-4);
  min-width: 150px;
  box-shadow: var(--shadow-soft);
}
.port.off {
  opacity: 0.55;
  border-style: dashed;
}
.port-num {
  font-size: var(--text-xl);
  font-weight: 700;
  letter-spacing: -0.02em;
}
.port-meta {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 4px;
  font-size: var(--text-xs);
}
.port-err {
  color: var(--bad);
  font-size: var(--text-xs);
  margin-top: 4px;
}
.port-add {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  align-items: center;
  margin-bottom: 12px;
}
/* DNS 账号 pane（原独立页下沉） */
.dns-cards {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
/* DNS 记录浏览（v0.9.5 恢复） */
.rec-section-title {
  margin: 18px 0 10px;
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.rec-selector {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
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
  gap: var(--sp-3);
}
.rec-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  padding: var(--sp-3) var(--sp-4);
  box-shadow: var(--shadow-soft);
}
.rec-head {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  min-width: 0;
}
.rec-name {
  font-size: var(--text-sm);
  word-break: break-all;
}
.rec-content {
  margin-top: 6px;
  font-size: var(--text-sm);
  word-break: break-all;
  color: var(--ink-2);
}
.rec-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-2);
  margin-top: 8px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
}
.rec-actions {
  display: flex;
  gap: var(--sp-2);
}
.type-tag {
  display: inline-block;
  padding: 1px var(--sp-2);
  border-radius: 6px;
  font-size: var(--text-2xs);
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
  border-radius: var(--radius-panel);
  padding: var(--sp-3) var(--sp-4);
  box-shadow: var(--shadow-soft);
}
.dns-head {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}
.dns-name {
  font-size: var(--text-md);
  font-weight: 600;
}
.dns-meta {
  display: flex;
  gap: var(--sp-3);
  flex-wrap: wrap;
  margin-top: 6px;
}
.dns-meta .ok {
  color: var(--ok);
}
.dns-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--sp-2);
  margin-top: 10px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
}
.tag {
  display: inline-block;
  padding: 1px var(--sp-2);
  white-space: nowrap;
  border-radius: 6px;
  background: var(--field);
  border: 1px solid var(--line);
  font-size: var(--text-2xs);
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
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.table-card {
  padding: var(--sp-2) var(--sp-4) var(--sp-3);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  overflow: hidden;
  box-shadow: var(--shadow-soft);
}
.cell-name {
  font-weight: 600;
  font-size: var(--text-md);
}
.mono {
  font-family: var(--mono);
}
.small {
  font-size: var(--text-xs);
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
  padding: var(--sp-6);
  text-align: center;
}
.dns-line {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.dns-chip {
  background: var(--field);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
  padding: 3px var(--sp-2);
  font-size: var(--text-xs);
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
  gap: var(--sp-3);
}
.grid-3 {
  display: grid;
  grid-template-columns: 1fr 1.4fr 1fr;
  gap: var(--sp-3);
}
.row-inline {
  display: flex;
  gap: var(--sp-2);
  width: 100%;
}
.switches {
  display: flex;
  gap: var(--sp-4);
  flex-wrap: wrap;
  margin: 4px 0 12px;
}
.hint {
  font-size: var(--text-xs);
  color: var(--muted);
  margin-top: 4px;
  line-height: 1.45;
}
/* 弹窗表单：label + 控件 + hint 的纵向字段（原 Element Plus el-form-item 布局） */
.form,
.dlg-form {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.field {
  min-width: 0;
}
.field > .label {
  margin-bottom: 6px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-2);
}
.row-actions {
  display: flex;
  gap: var(--sp-2);
}
.scope-tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
}

/* 分段小标题：把弹窗分成 入站 / 上游 两块，避免十几项平铺 */
.sec-label {
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
  margin: 4px 0 8px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
}
.map-preview {
  background: var(--field);
  border: 1px dashed var(--line);
  border-radius: var(--ctl-radius);
  padding: var(--sp-2) var(--sp-3);
  font-size: var(--text-xs);
  color: var(--ink-2);
  word-break: break-all;
  margin: 0 0 14px;
}
/* v0.10.0 G9：端口绑定列表 */
.port-bindings {
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius);
  padding: var(--sp-3) var(--sp-3);
  margin-bottom: 14px;
}
.port-binding-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  padding: var(--sp-1) 0;
}
.port-kind { width: 92px; flex: none; }
.port-num { width: 130px; flex: none; }
.port-cert { flex: 1; min-width: 140px; }
.port-no-cert { flex: 1; font-size: var(--text-xs); color: var(--muted); }
.port-add-row {
  display: flex;
  gap: var(--sp-2);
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
.cert-mode-group :deep(.n-radio-button) {
  margin: 0 6px 6px 0;
}
.cert-mode-body {
  padding: var(--sp-3) var(--sp-3);
  border-radius: var(--ctl-radius);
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
  gap: var(--sp-3);
  flex-wrap: wrap;
  padding: var(--sp-3) var(--sp-3);
  border-radius: var(--ctl-radius);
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
  font-size: var(--text-xs);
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
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.net-grid {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: 2px 0 var(--sp-1);
}
.net-item {
  display: flex;
  align-items: flex-start;
  gap: var(--sp-3);
}
.net-text {
  min-width: 0;
  flex: 1;
}
.net-name {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--ink-2);
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.net-item .hint {
  margin-top: 2px;
}
.mini-tag {
  padding: 0 var(--sp-1);
  border-radius: 5px;
  background: var(--field);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: var(--text-2xs);
  font-weight: 600;
}
.ttl-row {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 6px;
}

/* 移动端站点卡片 */
.site-cards {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.site-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  padding: var(--sp-3) var(--sp-4);
  box-shadow: var(--shadow-soft);
}
.site-card.off {
  opacity: 0.6;
}
.sc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--sp-3);
}
.sc-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sc-map {
  margin-top: 8px;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--ink-2);
  word-break: break-all;
}
.sc-tags {
  display: flex;
  gap: var(--sp-2);
  flex-wrap: wrap;
  margin-top: 8px;
}
.sc-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--sp-2);
  margin-top: 10px;
  padding-top: var(--sp-2);
  border-top: 1px solid var(--line-soft);
}

/* 弹窗：内容超高时自身滚动，绝不把页面撑出横向滚动条 */
:global(.site-dialog .n-card__content) {
  max-height: min(72vh, 760px);
  overflow-y: auto;
}

@media (max-width: 720px) {
  :global(.site-dialog) {
    margin-top: 3vh !important;
    margin-bottom: 3vh !important;
  }
  :global(.site-dialog .n-card__content) {
    max-height: 78vh;
    padding: 2px var(--sp-4) var(--sp-2);
  }
  :global(.site-dialog .n-card-header) {
    padding: var(--sp-4) var(--sp-4) var(--sp-1);
  }
  :global(.site-dialog .n-card__footer) {
    padding: var(--sp-2) var(--sp-4) var(--sp-4);
  }
  :global(.site-dialog .n-radio-group) {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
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
  padding: var(--sp-2) var(--sp-3);
  border-radius: var(--ctl-radius-sm);
  background: var(--danger-soft, rgba(220, 38, 38, 0.08));
  color: var(--danger, #b91c1c);
  font-size: var(--text-sm);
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
  gap: var(--sp-4);
  padding: var(--sp-2) 0;
  border-bottom: 1px solid var(--line-soft);
  min-width: 0;
}
.cert-kv:last-child {
  border-bottom: 0;
}
.cert-kv .k {
  flex: none;
  width: 92px;
  font-size: var(--text-sm);
  color: var(--muted);
}
.cert-kv .v {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--text-sm);
  word-break: break-all;
}
</style>
