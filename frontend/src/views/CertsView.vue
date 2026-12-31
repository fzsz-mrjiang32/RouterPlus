<script setup lang="ts">
/** 证书：剩余天数分级 + 使用方（含通配）+ 预填站点 Host + ACME HTTP-01 入口。 */
import { computed, h, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NAlert, NButton, NDataTable, NForm, NFormItem, NInput, NInputNumber, NModal, NSpin, NTag, useMessage } from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import { api, type Cert, type Site } from '../api'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import EmptyState from '../components/EmptyState.vue'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { certTone, daysLeft, sitesUsingCert } from '../utils/certs'
import { formatTime } from '../utils/format'
import { useUiStore } from '../stores/ui'
import { useLatest } from '../composables/useLatest'

const route = useRoute()
const router = useRouter()
const message = useMessage()
const ui = useUiStore()
const latest = useLatest()
const confirmDanger = useConfirmDanger()

/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const site = ref<Site | null>(null)
const sites = ref<Site[]>([])
const rows = ref<Cert[]>([])
const tlsListen = ref('')
const loading = ref(false)
const showSelfSigned = ref(false)
const showUpload = ref(false)
const showAcme = ref(false)
const acmeState = ref<{ state: string; message: string } | null>(null)
const selfForm = reactive({ domain: '', altNames: '', days: 90 })
const uploadForm = reactive({ domain: '', altNames: '', certPem: '', keyPem: '' })
const acmeForm = reactive({ domain: '', email: '' })

const scopeHosts = computed(() => {
  if (!site.value) return [] as string[]
  return (site.value.serverNames ?? []).map((h) => h.toLowerCase())
})

function splitNames(text: string) {
  return text.split(',').map((s) => s.trim()).filter(Boolean)
}

async function load() {
  const id = latest.nextId()
  loading.value = true
  try {
    const [all, allSites, sys, s] = await Promise.all([
      api.listCerts(),
      api.listSites(),
      api.systemInfo(),
      scopeId.value && scopeId.value > 0 ? api.getSite(scopeId.value) : Promise.resolve(null),
    ])
    if (!latest.isLatest(id)) return
    sites.value = allSites ?? []
    site.value = s
    tlsListen.value = sys.tlsListen ?? ''
    const allCerts = all ?? []
    if (scopeId.value === null || scopeId.value === 0) {
      rows.value = allCerts
    } else {
      const used = new Set(allCerts.filter((c) => sitesUsingCert(c, [s!]).length > 0).map((c) => c.id))
      rows.value = s ? allCerts.filter((c) => used.has(c.id)) : []
    }
  } catch (e) {
    if (latest.isLatest(id)) message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    if (latest.isLatest(id)) loading.value = false
  }
}

/** 打开弹窗先复位；站点上下文下用第一个 Host 预填 */
function openSelfSigned() {
  selfForm.domain = scopeHosts.value[0] ?? ''
  selfForm.altNames = scopeHosts.value.slice(1).join(', ')
  selfForm.days = 90
  showSelfSigned.value = true
}

function openUpload() {
  uploadForm.domain = scopeHosts.value[0] ?? ''
  uploadForm.altNames = scopeHosts.value.slice(1).join(', ')
  uploadForm.certPem = ''
  uploadForm.keyPem = ''
  showUpload.value = true
}

function openAcme() {
  acmeForm.domain = scopeHosts.value[0] ?? ''
  acmeForm.email = ''
  acmeState.value = null
  showAcme.value = true
}

async function submitSelfSigned() {
  if (!ui.canWrite) return
  try {
    await api.selfSigned({
      domain: selfForm.domain.trim(),
      altNames: splitNames(selfForm.altNames),
      days: selfForm.days ?? 90,
    })
    message.success(tlsListen.value ? '已生成，HTTPS 立刻生效' : '当前没有开启 TLS 监听，证书签了也用不上')
    showSelfSigned.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '生成失败')
  }
}

async function submitUpload() {
  if (!ui.canWrite) return
  try {
    await api.uploadCert({
      domain: uploadForm.domain.trim(),
      altNames: splitNames(uploadForm.altNames),
      certPem: uploadForm.certPem,
      keyPem: uploadForm.keyPem,
    })
    message.success('证书已生效')
    showUpload.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '上传失败')
  }
}

async function submitAcme() {
  if (!ui.canWrite) return
  try {
    await api.acmeIssue({
      domain: acmeForm.domain.trim(),
      email: acmeForm.email.trim(),
    })
    acmeState.value = { state: 'running', message: '已提交，正在通过 HTTP-01 校验；没有到期自动续期' }
    message.success('签发任务已提交，状态在下面查看')
    pollAcme()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '提交失败')
  }
}

async function pollAcme() {
  try {
    const s = await api.acmeStatus()
    acmeState.value = { state: s.state, message: s.message }
    if (s.state === 'ok') await load()
  } catch {
    /* 状态查询失败保留上次结果，不假称成功 */
  }
}

function remove(row: Cert) {
  const users = sitesUsingCert(row, sites.value)
  confirmDanger({
    title: '删除证书',
    objectName: row.domain,
    intro: `删除「${row.domain}」的证书后不可撤销。`,
    impacts: [
      users.length
        ? `正在使用它的站点：${users.map((u) => `${u.site.name}${u.wildcard ? '（通配）' : ''}`).join('、')}。`
        : '当前没有站点使用这张证书。',
      '证书表不按站点保存，删除会影响所有匹配它的站点。',
    ],
    onConfirm: async () => {
      await api.deleteCert(row.id)
      message.success('已删除')
      await load()
    },
  })
}

function toneOf(row: Cert): 'success' | 'warning' | 'error' {
  const t = certTone(row.expiresAt)
  return t === 'ok' ? 'success' : t === 'warn' ? 'warning' : 'error'
}

function usersText(row: Cert): string {
  const users = sitesUsingCert(row, sites.value)
  if (!users.length) return '无站点使用'
  return users.map((u) => `${u.site.name}${u.wildcard ? '（通配）' : ''}`).join('、')
}

const columns: DataTableColumns<Cert> = [
  { title: '域名', key: 'domain', width: 200 },
  { title: '备用域名', key: 'altNames', render: (r) => (r.altNames.length ? r.altNames.join(', ') : '-') },
  { title: '到期', key: 'expiresAt', width: 110, render: (r) => h(NTag, { size: 'tiny', bordered: false, type: toneOf(r) }, () => `${daysLeft(r.expiresAt)} 天`) },
  { title: '使用它的站点', key: 'users', width: 200, render: (r) => usersText(r) },
  { title: '创建时间', key: 'createdAt', width: 160, render: (r) => formatTime(r.createdAt) },
  {
    title: '操作',
    key: 'actions',
    width: 80,
    render: (r) => h(NButton, { size: 'small', quaternary: true, type: 'error', disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => remove(r) }, () => '删除'),
  },
]

onMounted(() => {
  load()
  if (route.query.new === '1') openSelfSigned()
})
watch(scopeId, load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">证书</h2>
        <div class="page-sub">HTTPS 用的证书，按域名自动匹配；保存后立刻生效，不用重启</div>
      </div>
      <div class="row">
        <n-button :disabled="!ui.canWrite" title="只读账号不能修改" @click="openUpload">上传 PEM</n-button>
        <n-button :disabled="!ui.canWrite" title="只读账号不能修改" @click="openAcme">用 ACME 签发</n-button>
        <n-button type="primary" :disabled="!ui.canWrite" title="只读账号不能修改" @click="openSelfSigned">生成自签证书</n-button>
      </div>
    </div>

    <n-alert v-if="!tlsListen" type="warning" :bordered="false" class="mb-12px">
      当前没有开启 TLS 监听（rp.toml 的 tls_listen 为空），证书签了也用不上。改完配置重启后再回来。
    </n-alert>

    <n-spin :show="loading">
      <EmptyState
        v-if="!rows.length && !loading"
        title="这个站点还没有证书"
        description="签一张证书才能走 HTTPS；自签证书在浏览器里会提示不受信任。"
        :actions="ui.canWrite ? [{ label: '生成自签证书', primary: true, onClick: openSelfSigned }] : []"
      />
      <ResponsiveTable v-else :columns="columns" :data="rows" :loading="loading">
        <template #card="{ row }">
          <div class="list-card">
            <div class="list-top">
              <span class="mono list-name">{{ row.domain }}</span>
              <n-tag size="small" :bordered="false" :type="toneOf(row)">{{ daysLeft(row.expiresAt) }} 天</n-tag>
            </div>
            <div class="hint">{{ row.altNames.length ? row.altNames.join(', ') : '无备用域名' }}</div>
            <div class="hint">使用方：{{ usersText(row) }}</div>
            <div class="hint">创建于 {{ formatTime(row.createdAt) }}</div>
            <div v-if="ui.canWrite" class="list-ops" @click.stop>
              <n-button size="tiny" quaternary type="error" @click="remove(row)">删除</n-button>
            </div>
          </div>
        </template>
      </ResponsiveTable>
    </n-spin>

    <n-modal v-model:show="showSelfSigned" preset="card" title="生成自签证书" class="form-modal">
      <n-form label-placement="top">
        <n-form-item label="主域名">
          <n-input v-model:value="selfForm.domain" placeholder="test.local" />
        </n-form-item>
        <n-form-item label="备用域名（逗号分隔）">
          <n-input v-model:value="selfForm.altNames" placeholder="www.test.local" />
        </n-form-item>
        <n-form-item label="有效天数（1..3650）">
          <n-input-number v-model:value="selfForm.days" :min="1" :max="3650" class="w-full" />
        </n-form-item>
      </n-form>
      <template #footer>
        <div class="modal-actions">
          <n-button @click="showSelfSigned = false">取消</n-button>
          <n-button type="primary" @click="submitSelfSigned">生成</n-button>
        </div>
      </template>
    </n-modal>

    <n-modal v-model:show="showUpload" preset="card" title="上传证书（PEM）" class="form-modal">
      <n-form label-placement="top">
        <n-form-item label="主域名">
          <n-input v-model:value="uploadForm.domain" placeholder="example.com" />
        </n-form-item>
        <n-form-item label="备用域名（逗号分隔）">
          <n-input v-model:value="uploadForm.altNames" placeholder="www.example.com" />
        </n-form-item>
        <n-form-item label="证书链 PEM">
          <n-input v-model:value="uploadForm.certPem" type="textarea" :rows="5" placeholder="-----BEGIN CERTIFICATE-----" />
        </n-form-item>
        <n-form-item label="私钥 PEM">
          <n-input v-model:value="uploadForm.keyPem" type="textarea" :rows="4" placeholder="-----BEGIN PRIVATE KEY-----" />
        </n-form-item>
      </n-form>
      <template #footer>
        <div class="modal-actions">
          <n-button @click="showUpload = false">取消</n-button>
          <n-button type="primary" @click="submitUpload">上传</n-button>
        </div>
      </template>
    </n-modal>

    <n-modal v-model:show="showAcme" preset="card" title="用 ACME HTTP-01 签发" class="form-modal">
      <n-form label-placement="top">
        <n-form-item label="主域名">
          <n-input v-model:value="acmeForm.domain" placeholder="demo.example.com" />
        </n-form-item>
        <n-form-item label="ACME 账户邮箱">
          <n-input v-model:value="acmeForm.email" placeholder="ops@example.com" />
        </n-form-item>
      </n-form>
      <div class="hint">前置条件：tls_listen 已配置，且这个域名的 80 端口可从公网访问。签发成功后不会自动续期，到期要重新发起。</div>
      <div v-if="acmeState" class="hint mt-8px">状态：{{ acmeState.state }} · {{ acmeState.message }}</div>
      <template #footer>
        <div class="modal-actions">
          <n-button @click="showAcme = false">关闭</n-button>
          <n-button tertiary @click="pollAcme">查状态</n-button>
          <n-button type="primary" @click="submitAcme">发起签发</n-button>
        </div>
      </template>
    </n-modal>
  </div>
</template>

<style scoped>
.mb-12px { margin-bottom: var(--sp-3); }
.mt-8px { margin-top: var(--sp-2); }
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 640px) {
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
