<script setup lang="ts">
import { h, onMounted, reactive, ref } from 'vue'
import {
  NButton, NCard, NDataTable, NForm, NFormItem, NInput, NSelect, NSpace, NTag,
  useDialog, useMessage,
} from 'naive-ui'
import type { DataTableColumns } from 'naive-ui'
import ResponsiveTable from '../components/ResponsiveTable.vue'
import { useConfirmDanger } from '../components/ConfirmDanger.vue'
import { api, type User } from '../api'
import { formatTime } from '../utils/format'
import { useUiStore } from '../stores/ui'

const message = useMessage()
const dialog = useDialog()
const ui = useUiStore()
const confirmDanger = useConfirmDanger()
const rows = ref<User[]>([])
const loading = ref(false)

const roleOptions = [
  { label: '管理员（可写）', value: 'admin' },
  { label: '只读', value: 'viewer' },
]

const form = reactive({ username: '', password: '', role: 'viewer' })

async function load() {
  loading.value = true
  try {
    rows.value = await api.listUsers()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载失败')
  } finally {
    loading.value = false
  }
}

async function add() {
  if (!ui.canWrite) return
  if (!form.username.trim()) return message.warning('请输入用户名')
  if (form.password.length < 8) return message.warning('口令至少 8 位')
  try {
    await api.createUser({
      username: form.username.trim(),
      password: form.password,
      role: form.role,
    })
    message.success('已创建')
    form.username = ''
    form.password = ''
    await load()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '创建失败')
  }
}

function resetPassword(row: User) {
  if (!ui.canWrite) return
  let next = ''
  dialog.info({
    title: `重置 ${row.username} 的口令`,
    content: () => h(NInput, {
      type: 'password',
      placeholder: '新口令（至少 8 位）',
      onUpdateValue: (v: string) => (next = v),
    }),
    positiveText: '重置',
    negativeText: '取消',
    onPositiveClick: async () => {
      if (next.length < 8) {
        message.warning('口令至少 8 位')
        return false
      }
      try {
        await api.updateUser(row.id, { password: next })
        message.success('已重置，该账号其它会话已失效')
      } catch (e) {
        message.error(e instanceof Error ? e.message : '重置失败')
      }
      return true
    },
  })
}

function toggleRole(row: User) {
  if (!ui.canWrite) return
  const next = row.role === 'admin' ? 'viewer' : 'admin'
  dialog.warning({
    title: '调整角色',
    content: `把 ${row.username} 设为「${next === 'admin' ? '管理员' : '只读'}」？`,
    positiveText: '确认',
    negativeText: '取消',
    onPositiveClick: async () => {
      try {
        await api.updateUser(row.id, { role: next })
        message.success('已更新')
        await load()
      } catch (e) {
        message.error(e instanceof Error ? e.message : '更新失败')
      }
    },
  })
}

function remove(row: User) {
  confirmDanger({
    title: '删除账号',
    objectName: row.username,
    impacts: ['这个账号的会话会立即失效，且不能撤销。'],
    onConfirm: async () => {
      await api.deleteUser(row.id)
      message.success('已删除')
      await load()
    },
  })
}

const columns: DataTableColumns<User> = [
  { title: '用户名', key: 'username', width: 180, render: (r) => h('span', { class: 'mono' }, r.username) },
  {
    title: '角色',
    key: 'role',
    width: 120,
    render: (r) => h(NTag, {
      size: 'small',
      bordered: false,
      type: r.role === 'admin' ? 'info' : 'default',
    }, () => (r.role === 'admin' ? '管理员' : '只读')),
  },
  { title: '创建时间', key: 'createdAt', width: 180, render: (r) => h('span', { class: 'mono' }, formatTime(r.createdAt)) },
  {
    title: '操作',
    key: 'actions',
    render: (r) => h(NSpace, { size: 4 }, () => [
      h(NButton, { size: 'tiny', quaternary: true, disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => resetPassword(r) }, () => '重置口令'),
      h(NButton, { size: 'tiny', quaternary: true, disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => toggleRole(r) }, () => (r.role === 'admin' ? '降为只读' : '设为管理员')),
      h(NButton, { size: 'tiny', quaternary: true, type: 'error', disabled: !ui.canWrite, title: ui.canWrite ? '' : '只读账号不能修改', onClick: () => remove(r) }, () => '删除'),
    ]),
  },
]

onMounted(load)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h2 class="page-title">账号</h2>
        <div class="page-sub">管理员可写，只读账号只能看；至少保留一个管理员</div>
      </div>
    </div>

    <n-card :bordered="false" size="small" class="mb-12px">
      <n-form inline label-placement="left" :show-feedback="false" :disabled="!ui.canWrite">
        <n-form-item label="用户名">
          <n-input v-model:value="form.username" placeholder="字母/数字/-_. " class="w-180px" />
        </n-form-item>
        <n-form-item label="初始口令">
          <n-input v-model:value="form.password" type="password" placeholder="至少 8 位" class="w-180px" />
        </n-form-item>
        <n-form-item label="角色">
          <n-select v-model:value="form.role" :options="roleOptions" class="w-170px" />
        </n-form-item>
        <n-form-item>
          <n-button type="primary" @click="add">添加账号</n-button>
        </n-form-item>
      </n-form>
    </n-card>

    <ResponsiveTable
      :columns="columns"
      :data="rows"
      :loading="loading"
      empty-title="还没有账号"
      empty-description="在上方添加管理员或只读账号。"
    >
      <template #card="{ row }">
        <div class="list-card">
          <div class="list-top">
            <span class="mono list-name">{{ row.username }}</span>
            <n-tag size="small" :bordered="false" :type="row.role === 'admin' ? 'info' : 'default'">
              {{ row.role === 'admin' ? '管理员' : '只读' }}
            </n-tag>
          </div>
          <div class="hint">创建于 {{ formatTime(row.createdAt) }}</div>
          <div class="list-ops" @click.stop>
            <n-button size="tiny" quaternary @click="resetPassword(row)">重置口令</n-button>
            <n-button size="tiny" quaternary @click="toggleRole(row)">{{ row.role === 'admin' ? '降为只读' : '设为管理员' }}</n-button>
            <n-button size="tiny" quaternary type="error" @click="remove(row)">删除</n-button>
          </div>
        </div>
      </template>
    </ResponsiveTable>
  </div>
</template>