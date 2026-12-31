<script setup lang="ts">
/** 站点字段表单：SiteSettingsView 与建站向导共用同一套 :rules / :model。 */
import { computed, ref, watch } from 'vue'
import { NForm, NFormItem, NInput, NInputNumber, NSelect, NSwitch, type FormInst, type FormRules } from 'naive-ui'
import type { SiteInput } from '../../api'
import { SITE_NAME_MAX, hostProblem, normalizeHostText, upstreamProblem } from './siteRules'

const props = withDefaults(
  defineProps<{
    model: SiteInput
    namesText: string
    onlyUpstream?: boolean
    disabled?: boolean
  }>(),
  { onlyUpstream: false, disabled: false },
)
const emit = defineEmits<{ (e: 'update:namesText', value: string): void }>()
const formRef = ref<FormInst | null>(null)

watch(
  () => props.namesText,
  (text) => {
    props.model.serverNames = normalizeHostText(text)
  },
  { immediate: true },
)

const rules: FormRules = {
  name: [
    { required: true, message: '站点名称不能为空', trigger: ['blur', 'input'] },
    { max: SITE_NAME_MAX, message: `站点名称不能超过 ${SITE_NAME_MAX} 个字符`, trigger: ['blur', 'input'] },
  ],
  serverNames: [
    {
      validator: (_rule, value: string[]) => {
        if (!value?.length) return new Error('至少填一个 Host（逗号分隔）')
        for (const h of value) {
          const err = hostProblem(h)
          if (err) return new Error(`${h}：${err}`)
        }
        return true
      },
      trigger: ['blur', 'input'],
    },
  ],
  upstreamHost: [
    {
      validator: () => {
        const err = upstreamProblem(props.model).upstreamHost
        return err ? new Error(err) : true
      },
      trigger: ['blur', 'input'],
    },
  ],
  upstreamPort: [
    {
      validator: () => {
        const err = upstreamProblem(props.model).upstreamPort
        return err ? new Error(err) : true
      },
      trigger: ['blur', 'input'],
    },
  ],
  cacheTtl: [
    { type: 'number', min: 1, message: '缓存 TTL 至少 1 秒', trigger: ['blur', 'input'] },
  ],
}

const schemeOptions = [
  { label: 'http', value: 'http' },
  { label: 'https', value: 'https' },
]

const modelProxy = computed(() => props.model)

function onNames(value: string) {
  emit('update:namesText', value)
  props.model.serverNames = normalizeHostText(value)
}

async function validate(): Promise<boolean> {
  try {
    await formRef.value?.validate()
    return true
  } catch {
    return false
  }
}

defineExpose({ validate })
</script>

<template>
  <n-form ref="formRef" :model="modelProxy" :rules="rules" label-placement="top" :disabled="disabled">
    <template v-if="!onlyUpstream">
      <n-form-item label="名称" path="name">
        <n-input :value="model.name" placeholder="例如 demo" @update:value="(v: string) => (model.name = v)" />
      </n-form-item>
      <n-form-item label="Host（逗号分隔，支持 *.example.com）" path="serverNames">
        <n-input
          :value="namesText"
          placeholder="demo.example.com, *.example.com"
          @update:value="onNames"
        />
      </n-form-item>
    </template>

    <n-form-item label="上游协议" path="upstreamScheme">
      <n-select
        v-model:value="model.upstreamScheme"
        :options="schemeOptions"
        placeholder="纯跳转站点不需要回源，可留空"
      />
    </n-form-item>
    <n-form-item label="上游主机" path="upstreamHost">
      <n-input
        v-model:value="model.upstreamHost"
        placeholder="127.0.0.1 或 example.com（纯跳转可留空）"
      />
    </n-form-item>
    <n-form-item label="上游端口" path="upstreamPort">
      <n-input-number v-model:value="model.upstreamPort" :min="1" :max="65535" class="w-full" />
    </n-form-item>
    <n-form-item label="上游基础路径（可选）" path="upstreamPath">
      <n-input v-model:value="model.upstreamPath" placeholder="/base" />
    </n-form-item>

    <template v-if="!onlyUpstream">
      <n-form-item label="监听端口（留空 = 任意）" path="listenPort">
        <n-input-number v-model:value="model.listenPort" :min="1" :max="65535" clearable class="w-full" />
      </n-form-item>
      <n-form-item label="启用响应缓存" path="cacheEnabled">
        <n-switch v-model:value="model.cacheEnabled" />
      </n-form-item>
      <n-form-item v-if="model.cacheEnabled" label="缓存 TTL（秒）" path="cacheTtl">
        <n-input-number v-model:value="model.cacheTtl" :min="1" class="w-full" />
      </n-form-item>
      <n-form-item label="启用站点" path="enabled">
        <n-switch v-model:value="model.enabled" />
      </n-form-item>
    </template>
  </n-form>
</template>
