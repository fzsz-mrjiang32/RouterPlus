<script lang="ts">
/** 供各视图直接 import 的统一危险确认函数；实现见 composables/useConfirmDanger.ts。 */
export { useConfirmDanger, useConfirmDanger as confirmDanger, type DangerConfirmOptions } from '../composables/useConfirmDanger'
</script>

<script setup lang="ts">
import { reactive, ref, watch } from 'vue'
import { NButton, NInput, NModal, useMessage } from 'naive-ui'

/**
 * 弹窗形态的危险确认（删除站点等影响面最大的操作）：
 * 对象名 + 影响面条数 + 不可撤销提示 + 输入站点名才能提交 + 异步 loading 防连点。
 */
const props = withDefaults(
  defineProps<{
    show: boolean
    title?: string
    objectName?: string
    impacts?: string[]
    requireName?: string
    confirmText?: string
    onConfirm?: () => Promise<void> | void
  }>(),
  {
    title: '删除',
    objectName: '',
    impacts: () => [],
    requireName: '',
    confirmText: '删除',
  },
)
const emit = defineEmits<{ (e: 'update:show', v: boolean): void }>()

const message = useMessage()
const loading = ref(false)
const typed = reactive({ value: '' })

watch(
  () => props.show,
  (open) => {
    if (open) typed.value = ''
  },
)

async function submit() {
  if (loading.value) return
  if (props.requireName && typed.value.trim() !== props.requireName) return
  loading.value = true
  try {
    await props.onConfirm?.()
    emit('update:show', false)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '请求失败')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    :title="title"
    class="form-modal"
    @update:show="(v: boolean) => emit('update:show', v)"
  >
    <div class="stack">
      <div>删除「{{ objectName }}」后不可撤销。</div>
      <div v-for="line in impacts" :key="line" class="hint">{{ line }}</div>
      <div v-if="requireName">
        <div class="hint">输入「{{ requireName }}」确认：</div>
        <n-input v-model:value="typed.value" :placeholder="requireName" />
      </div>
    </div>
    <template #footer>
      <div class="modal-actions">
        <n-button :disabled="loading" @click="emit('update:show', false)">取消</n-button>
        <n-button
          type="error"
          :disabled="loading || (!!requireName && typed.value.trim() !== requireName)"
          :loading="loading"
          @click="submit"
        >
          {{ confirmText }}
        </n-button>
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
