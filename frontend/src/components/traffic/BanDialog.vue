<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { NButton, NForm, NFormItem, NInput, NInputNumber, NModal, NSelect, useMessage } from 'naive-ui'
import { api } from '../../api'
import { useUiStore } from '../../stores/ui'

const props = defineProps<{ show: boolean; ip: string }>()
const emit = defineEmits<{ (e: 'update:show', v: boolean): void; (e: 'saved'): void }>()

const message = useMessage()
const ui = useUiStore()
const saving = ref(false)
const form = reactive({ method: 'status403', ttlSecs: 3600, reason: '' })

watch(
  () => props.show,
  (open) => {
    if (open) {
      form.method = 'status403'
      form.ttlSecs = 3600
      form.reason = '从流量页封禁'
    }
  },
)

async function submit() {
  if (!ui.canWrite) return
  if (!props.ip.trim()) {
    message.warning('缺少要封禁的 IP')
    return
  }
  saving.value = true
  try {
    await api.createBan({
      target: props.ip.trim(),
      method: form.method,
      ttlSecs: form.ttlSecs ?? 0,
      reason: form.reason,
    })
    message.success(`已封禁 ${props.ip}`)
    emit('saved')
    emit('update:show', false)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '封禁失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    title="封禁 IP"
    class="form-modal"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <n-form label-placement="top" :show-feedback="false">
      <n-form-item label="IP / CIDR">
        <n-input :value="ip" readonly class="mono" />
      </n-form-item>
      <n-form-item label="处理方式">
        <n-select
          v-model:value="form.method"
          :options="[
            { label: '直接返回 403', value: 'status403' },
            { label: '掐断连接', value: 'drop' },
          ]"
        />
      </n-form-item>
      <n-form-item label="时长（秒，0 = 永久）">
        <n-input-number v-model:value="form.ttlSecs" :min="0" placeholder="3600" class="w-full" />
      </n-form-item>
      <n-form-item label="原因">
        <n-input v-model:value="form.reason" placeholder="可选，例如 扫描器" />
      </n-form-item>
    </n-form>
    <template #footer>
      <div class="modal-actions">
        <n-button @click="emit('update:show', false)">取消</n-button>
        <n-button type="error" :loading="saving" @click="submit">封禁</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.modal-actions { display: flex; justify-content: flex-end; gap: var(--sp-2); }
@media (max-width: 640px) {
  .modal-actions { flex-direction: column-reverse; }
  .modal-actions > * { width: 100%; }
}
</style>
