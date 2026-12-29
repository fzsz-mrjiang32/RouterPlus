<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from 'vue'
import {
  NAlert, NButton, NCard, NDataTable, NForm, NFormItem, NInput, NInputNumber, NModal, NSpace, NTag,
  useMessage, useDialog,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { useRoute } from 'vue-router'
import { api, type AcmeRenewal, type AcmeStatus, type Cert } from '../api'
import { formatRemain, formatTime } from '../utils/format'

const route = useRoute()
const message = useMessage()
/** 站点作用域：/sites/:id/... 时只看这个站点的配置 */
const scopeId = computed(() => (route.params.id === undefined ? null : Number(route.params.id)))
const localScope = computed(() => (scopeId.value === null || scopeId.value === 0 ? null : scopeId.value))
const dialog = useDialog()
const rows = ref<Cert[]>([])
const renewals = ref<AcmeRenewal[]>([])
const loading = ref(false)

const showSelfSigned = ref(false)
const showUpload = ref(false)
const showAcme = ref(false)
const selfForm = reactive({ domain: '', altNames: '', days: 90 })
const uploadForm = reactive({ domain: '', altNames: '', certPem: '', keyPem: '' })
const acmeForm = reactive({ domain: '', email: '', directoryUrl: '' })
const acmeStatus = ref<AcmeStatus | null>(null)

async function load() {
  loading.value = true
  try {
    const [all, managed, currentAcmeStatus] = await Promise.all([
      api.listCerts(),
      api.listAcmeRenewals(),
      api.acmeStatus(),
    ])
    acmeStatus.value = currentAcmeStatus
    if (scopeId.value === null || scopeId.value === 0) {
      rows.value = all
      renewals.value = managed
    } else {
      const site = await api.getSite(scopeId.value)
      const names = new Set((site.serverNames ?? []).map((n) => n.toLowerCase()))
      rows.value = all.filter((c) => names.has(c.domain.toLowerCase()))
      renewals.value = managed.filter((r) => names.has(r.domain.toLowerCase()))
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function submitAcme() {
  try {
    acmeStatus.value = await api.startAcme({
      domain: acmeForm.domain.trim(),
      email: acmeForm.email.trim(),
      directoryUrl: acmeForm.directoryUrl.trim() || undefined,
    })
    showAcme.value = false
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 1000))
      acmeStatus.value = await api.acmeStatus()
      if (acmeStatus.value.state !== 'running') break
    }
    if (acmeStatus.value.state === 'ok') message.success(acmeStatus.value.message)
    else if (acmeStatus.value.state === 'failed') message.error(acmeStatus.value.message)
    else message.info('签发仍在后台运行，可稍后刷新查看')
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : 'ACME 签发失败')
  }
}

function splitNames(text: string) {
  return text.split(',').map((s) => s.trim()).filter(Boolean)
}

async function submitSelfSigned() {
  try {
    await api.selfSigned({
      domain: selfForm.domain.trim(),
      altNames: splitNames(selfForm.altNames),
      days: selfForm.days ?? 90,
    })
    message.success('自签证书已生成并热加载')
    showSelfSigned.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '生成失败')
  }
}

async function submitUpload() {
  try {
    await api.uploadCert({
      domain: uploadForm.domain.trim(),
      altNames: splitNames(uploadForm.altNames),
      certPem: uploadForm.certPem,
      keyPem: uploadForm.keyPem,
    })
    message.success('证书已上传并热加载')
    showUpload.value = false
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '上传失败')
  }
}

function remove(row: Cert) {
  dialog.warning({
    title: '删除证书',
    content: `确认删除 ${row.domain} 的证书？`,
    positiveText: '删除',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.deleteCert(row.id)
        message.success('已删除')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '删除失败')
      }
    },
  })
}

const columns: DataTableColumns<Cert> = [
  { title: '域名', key: 'domain', width: 200 },
  { title: '备用域名', key: 'altNames', render: (r) => (r.altNames.length ? r.altNames.join(', ') : '-') },
  { title: '到期', key: 'expiresAt', width: 110, render: (r) => formatRemain(r.expiresAt) },
  { title: '创建时间', key: 'createdAt', width: 160, render: (r) => formatTime(r.createdAt) },
  {
    title: '操作',
    key: 'actions',
    width: 80,
    render: (r) => h(NButton, { size: 'small', quaternary: true, type: 'error', onClick: () => remove(r) }, () => '删除'),
  },
]

const renewalColumns: DataTableColumns<AcmeRenewal> = [
  { title: '域名', key: 'domain', width: 180 },
  {
    title: '状态',
    key: 'state',
    width: 100,
    render: (r) => h(NTag, { type: r.state === 'failed' ? 'error' : 'success', size: 'small' }, () => r.state === 'failed' ? '续期失败' : '已监控'),
  },
  { title: '证书到期', key: 'expiresAt', width: 160, render: (r) => formatRemain(r.expiresAt) },
  { title: '下次重试', key: 'retryAt', width: 170, render: (r) => r.retryAt ? formatTime(r.retryAt) : '续期窗口前' },
  { title: '最近状态', key: 'message' },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">证书</h2>
        <div class="page-sub">TLS 终止用证书，按 SNI 匹配域名；保存后热加载，无需重启</div>
      </div>
      <n-space>
        <n-button type="info" @click="showAcme = true">申请 ACME 证书</n-button>
        <n-button @click="showUpload = true">上传 PEM</n-button>
        <n-button type="primary" @click="showSelfSigned = true">生成自签证书</n-button>
      </n-space>
    </div>

    <n-card title="ACME 自动续期" size="small" class="mb-4">
      <div class="page-sub mb-3">证书到期前 30 天自动续期；失败会保留当前证书并按退避策略重试。</div>
      <n-alert v-if="acmeStatus?.state" :type="acmeStatus.state === 'failed' ? 'error' : acmeStatus.state === 'running' ? 'info' : 'success'" class="mb-3">
        {{ acmeStatus.message }}
      </n-alert>
      <n-data-table :columns="renewalColumns" :data="renewals" :loading="loading" :row-key="(row: AcmeRenewal) => row.domain" />
    </n-card>

    <ResponsiveTable :columns="columns" :data="rows" :loading="loading">
      <template #card="{ row }">
        <div class="list-card">
          <div class="list-top">
            <span class="mono list-name">{{ row.domain }}</span>
            <n-tag size="small" :bordered="false">{{ formatRemain(row.expiresAt) }}</n-tag>
          </div>
          <div class="hint">{{ row.altNames.length ? row.altNames.join(', ') : '无备用域名' }}</div>
          <div class="hint">创建于 {{ formatTime(row.createdAt) }}</div>
          <div class="list-ops" @click.stop>
            <n-button size="tiny" quaternary type="error" @click="remove(row)">删除</n-button>
          </div>
        </div>
      </template>
    </ResponsiveTable>

    <n-modal v-model:show="showSelfSigned" preset="card" title="生成自签证书" class="w-460px">
      <n-form label-placement="top">
        <n-form-item label="主域名">
          <n-input v-model:value="selfForm.domain" placeholder="test.local" />
        </n-form-item>
        <n-form-item label="备用域名（逗号分隔）">
          <n-input v-model:value="selfForm.altNames" placeholder="www.test.local" />
        </n-form-item>
        <n-form-item label="有效天数">
          <n-input-number v-model:value="selfForm.days" :min="1" :max="3650" class="w-full" />
        </n-form-item>
      </n-form>
      <template #footer>
        <n-space justify="end">
          <n-button @click="showSelfSigned = false">取消</n-button>
          <n-button type="primary" @click="submitSelfSigned">生成</n-button>
        </n-space>
      </template>
    </n-modal>

    <n-modal v-model:show="showUpload" preset="card" title="上传证书（PEM）" class="w-560px">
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
        <n-space justify="end">
          <n-button @click="showUpload = false">取消</n-button>
          <n-button type="primary" @click="submitUpload">上传</n-button>
        </n-space>
      </template>
    </n-modal>

    <n-modal v-model:show="showAcme" preset="card" title="申请 ACME 证书" class="w-460px">
      <n-form label-placement="top">
        <n-form-item label="域名">
          <n-input v-model:value="acmeForm.domain" placeholder="example.com" />
        </n-form-item>
        <n-form-item label="联系邮箱">
          <n-input v-model:value="acmeForm.email" placeholder="admin@example.com" />
        </n-form-item>
        <n-form-item label="ACME Directory（可选）">
          <n-input v-model:value="acmeForm.directoryUrl" placeholder="留空使用 Let's Encrypt" />
        </n-form-item>
      </n-form>
      <template #footer>
        <n-space justify="end">
          <n-button @click="showAcme = false">取消</n-button>
          <n-button type="primary" @click="submitAcme">申请并启用</n-button>
        </n-space>
      </template>
    </n-modal>
  </div>
</template>
